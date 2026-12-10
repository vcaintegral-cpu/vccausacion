// Normalización de centavos del documento (todas las empresas).
//
// Los precios unitarios con 3 decimales (2179,973 × 5) redondean cada renglón a centavos y la suma de los
// renglones queda a ~1 centavo del subtotal que trae el documento; además algunos documentos traen el subtotal
// BRUTO y un descuento solo informativo (los renglones ya vienen netos). Las guardas contables exigen
// subtotal = suma de renglones y subtotal + IVA + INC + recargo = total, así que el documento se deja
// consistente desde el origen, sin renglones ni ajuste al peso:
// - El subtotal real es el que implica el total: total − IVA − INC − recargo.
// - Si la suma de los renglones está a ≤ ~medio centavo por renglón (tope $1) de ese subtotal, el centavo
//   se suma o resta al renglón de mayor valor (valor unitario incluido) y el descuento informativo se anula.
// - Una diferencia mayor NO se toca (descuento global real con renglones brutos, error de lectura): la revisan
//   el reparto de cargos y las validaciones existentes.
import { roundCOP } from "@/lib/money";

type LineaN = { subtotal?: number; total: number; quantity: number; unit_value: number; discount: number };
type DocN = { subtotal: number; iva: number; impoconsumo: number; discount: number; surcharge?: number; total: number; lines: LineaN[] };

export type ResultadoNormalizacion<T> = { data: T; nota: string } | null;

export function normalizarCentavos<T extends DocN>(d0: T): ResultadoNormalizacion<T> {
  if (!d0.lines.length) return null;
  // Descuento por renglón informativo: Siigo calcula cantidad × valor unitario − descuento. Si el valor unitario ya
  // es neto (cantidad × unitario = subtotal del renglón) y el renglón trae además un descuento, Siigo lo restaría
  // dos veces («Siigo calcularía» un subtotal menor): el descuento del renglón se anula.
  let descuentosAnulados = 0;
  const lineasSinDoble = d0.lines.map((l) => {
    const descuento = Number(l.discount || 0);
    if (!(descuento > 0)) return l;
    const bruto = (Number(l.quantity || 0) || 1) * Number(l.unit_value || 0);
    const subtotal = Number(l.subtotal ?? l.total ?? 0);
    const cuadraConDescuento = Math.abs(bruto - descuento - subtotal) <= 0.02 + Math.abs(subtotal) * 1e-6;
    const unitarioYaNeto = Math.abs(bruto - subtotal) <= 0.02 + Math.abs(subtotal) * 1e-6;
    if (cuadraConDescuento || !unitarioYaNeto) return l;
    descuentosAnulados += descuento;
    return { ...l, discount: 0 };
  });
  const d = (descuentosAnulados > 0 ? { ...d0, lines: lineasSinDoble } : d0) as T;
  // Documento de UN solo renglón cuyo subtotal leído no coincide con el del encabezado: el encabezado manda si es
  // coherente por sí solo (el IVA es exactamente el 19 % o el 5 % de ese subtotal y total = subtotal + impuestos). La
  // cantidad redondeada del PDF (83,56 × 65.100 − 73.433,19 = 5.366.322,81) puede dar unos pesos más que el valor
  // impreso del renglón (5.366.062,41); como Siigo calcula con cantidad × unitario, el renglón se ajusta al encabezado.
  let unicoRenglonAjustado = false;
  const objetivoEnc = roundCOP(roundCOP(d.total) - roundCOP(d.iva) - roundCOP(d.impoconsumo || 0) - roundCOP(d.surcharge ?? 0));
  let dUnico = d;
  if (d.lines.length === 1) {
    const l = d.lines[0]!;
    const sub = roundCOP(Number(l.subtotal ?? l.total ?? 0));
    const dif = Math.abs(sub - objetivoEnc);
    const ivaCoherente = [19, 5].some((t) => Math.abs(roundCOP(d.iva) - roundCOP((objetivoEnc * t) / 100)) <= 1);
    const cantidad = Number(l.quantity || 0);
    if (dif > 0.01 && dif <= Math.max(1, objetivoEnc * 0.005) && ivaCoherente && cantidad > 0 && objetivoEnc > 0) {
      unicoRenglonAjustado = true;
      dUnico = {
        ...d,
        lines: [
          {
            ...l,
            subtotal: objetivoEnc,
            total: objetivoEnc,
            unit_value: Math.round(((objetivoEnc + Number(l.discount || 0)) / cantidad) * 1e6) / 1e6,
          },
        ],
      } as T;
    }
  }
  // Valor unitario incoherente con el subtotal del renglón: cantidad × unitario − descuento debe dar el subtotal. Si los
  // subtotales de los renglones SÍ cuadran con el documento (total − IVA − INC − recargo), el subtotal es lo confiable
  // (la cantidad o el unitario leídos del PDF traen error) y el unitario se recalcula; sin esto Siigo calcula otra base.
  let unitariosAjustados = 0;
  const objetivoDoc = roundCOP(roundCOP(dUnico.total) - roundCOP(dUnico.iva) - roundCOP(dUnico.impoconsumo || 0) - roundCOP(dUnico.surcharge ?? 0));
  const sumaSubtotales = roundCOP(dUnico.lines.reduce((acc, l) => acc + roundCOP(Number(l.subtotal ?? l.total ?? 0)), 0));
  const subtotalesConfiables = Math.abs(sumaSubtotales - objetivoDoc) <= Math.min(1, Math.ceil(dUnico.lines.length / 2) / 100) + 1e-9;
  const lineasUnitario = subtotalesConfiables
    ? dUnico.lines.map((l) => {
        const cantidad = Number(l.quantity || 0);
        const subtotal = roundCOP(Number(l.subtotal ?? l.total ?? 0));
        if (!(cantidad > 0) || !(subtotal > 0)) return l;
        const calculado = cantidad * Number(l.unit_value || 0) - Number(l.discount || 0);
        if (Math.abs(calculado - subtotal) <= 0.05) return l;
        unitariosAjustados += 1;
        return { ...l, unit_value: Math.round(((subtotal + Number(l.discount || 0)) / cantidad) * 1e6) / 1e6 };
      })
    : dUnico.lines;
  const d2 = (unitariosAjustados > 0 ? { ...dUnico, lines: lineasUnitario } : dUnico) as T;
  const notas = [
    descuentosAnulados > 0 ? `descuentos de renglón ${roundCOP(descuentosAnulados).toFixed(2)} anulados (el valor unitario ya es neto)` : "",
    unicoRenglonAjustado ? "renglón único ajustado al subtotal del encabezado (su IVA y su total lo confirman)" : "",
    unitariosAjustados > 0 ? `valor unitario recalculado en ${unitariosAjustados} renglón(es) para que cantidad × unitario − descuento dé su subtotal` : "",
  ].filter(Boolean);
  const nota0 = notas.join("; ");
  const resultado = normalizarEncabezado(d2);
  if (!resultado && !nota0) return null;
  if (!resultado) return { data: d2, nota: `Normalización de centavos: ${nota0}.` };
  return nota0 ? { data: resultado.data, nota: resultado.nota.replace("Normalización de centavos: ", `Normalización de centavos: ${nota0}; `) } : resultado;
}

function normalizarEncabezado<T extends DocN>(d: T): ResultadoNormalizacion<T> {
  const n = d.lines.length;
  if (!n) return null;
  // Valor tal como se guarda: cada renglón redondeado a centavos.
  const valor = (l: LineaN) => roundCOP(Number(l.subtotal ?? l.total ?? 0));
  const sumaLineas = roundCOP(d.lines.reduce((s, l) => s + valor(l), 0));
  const objetivo = roundCOP(roundCOP(d.total) - roundCOP(d.iva) - roundCOP(d.impoconsumo || 0) - roundCOP(d.surcharge ?? 0));
  const tolerancia = Math.min(1, Math.ceil(n / 2) / 100);
  const diferencia = roundCOP(objetivo - sumaLineas);
  if (Math.abs(diferencia) > tolerancia + 1e-9) return null;
  const subtotalYaCuadra = Math.abs(roundCOP(d.subtotal) - objetivo) < 0.005;
  if (diferencia === 0 && subtotalYaCuadra && !d.discount) return null;
  let mayor = 0;
  d.lines.forEach((l, i) => {
    if (valor(l) > valor(d.lines[mayor]!)) mayor = i;
  });
  const lines = d.lines.map((l, i) => {
    if (i !== mayor || diferencia === 0) return l;
    const subtotal = roundCOP(valor(l) + diferencia);
    const cantidad = Number(l.quantity || 0) || 1;
    return { ...l, subtotal, total: subtotal, unit_value: Math.round(((subtotal + Number(l.discount || 0)) / cantidad) * 1e6) / 1e6 };
  });
  const partes: string[] = [];
  if (diferencia !== 0) partes.push(`${diferencia > 0 ? "+" : "−"}${Math.abs(diferencia).toFixed(2)} al renglón de mayor valor`);
  if (!subtotalYaCuadra) partes.push(`subtotal ${roundCOP(d.subtotal).toFixed(2)} → ${objetivo.toFixed(2)} (el que implica el total)`);
  if (d.discount) partes.push(`descuento informativo ${roundCOP(d.discount).toFixed(2)} anulado (los renglones ya vienen netos)`);
  return {
    data: { ...d, subtotal: objetivo, discount: 0, lines },
    nota: `Normalización de centavos: ${partes.join("; ")}.`,
  };
}
