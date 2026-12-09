// Concepto de retención sugerido para un impuesto de retención según su nombre y tarifa (todas las empresas).
// Se usa en Administración → Bases mínimas («Sugerir todos») y, si el impuesto no tiene concepto asignado, al decidir
// si la base de una factura alcanza la base mínima (precedente-tributario.ts: baseMinimaDe).
import type { ConceptoBase, ImpuestoConfigurado } from "@/lib/precedente-tributario";

const sinTildes = (s: string) => s.normalize("NFD").replace(/[\u0300-\u036f]/g, "").toLowerCase();

const VACIAS = new Set([
  "de",
  "la",
  "el",
  "en",
  "por",
  "y",
  "o",
  "a",
  "los",
  "las",
  "del",
  "con",
  "sin",
  "para",
  "retencion",
  "rete",
  "fuente",
  "retefuente",
  "rte",
  "rtf",
  "ret",
  "tarifa",
  "otros",
  "otras",
  "otro",
  "varios",
  "general",
  "generales",
  "pagos",
  "valor",
  "impuesto",
]);
const palabras = (t: string) =>
  sinTildes(t)
    .replace(/[^a-z0-9 ]+/g, " ")
    .split(/\s+/)
    .filter((w) => w.length > 2 && !VACIAS.has(w) && !/^\d/.test(w));

/**
 * Concepto sugerido para una retención: palabras en común entre el nombre del
 * impuesto y el concepto (por raíz), más la tarifa igual a la del concepto. Si
 * el nombre no dice "no declarante", se prefiere el concepto general de
 * declarantes. Solo sugiere si hay un único mejor candidato.
 */
export function sugerirConcepto(
  tax: Pick<ImpuestoConfigurado, "name" | "rate">,
  conceptos: ConceptoBase[],
): string | null {
  const delImpuesto = palabras(tax.name);
  if (!delImpuesto.length) return null;
  const noDeclarante = /no\s*declarante/.test(sinTildes(tax.name));
  const raiz = (w: string) => w.slice(0, 5);
  const puntajes = conceptos.map((c) => {
    const delConcepto = new Set(palabras(c.concepto).map(raiz));
    const comunes = delImpuesto.filter((w) => delConcepto.has(raiz(w))).length;
    if (!comunes) return { c, p: 0 };
    const tarifa = noDeclarante
      ? c.tarifa_no_declarante
      : (c.tarifa_declarante ?? c.tarifa_no_declarante);
    let p = comunes * 10;
    if (tarifa != null && Number(tarifa) === Number(tax.rate)) p += 5;
    else if (
      Number(c.tarifa_declarante) === Number(tax.rate) ||
      Number(c.tarifa_no_declarante) === Number(tax.rate)
    )
      p += 2;
    const concepto = sinTildes(c.concepto);
    if (/general/.test(concepto)) p += 2;
    if (/no declarante/.test(concepto) !== noDeclarante) p -= 1;
    return { c, p };
  });
  const orden = puntajes.filter((x) => x.p > 0).sort((a, b) => b.p - a.p);
  if (!orden.length || (orden.length > 1 && orden[0]!.p === orden[1]!.p)) return null;
  return orden[0]!.c.id;
}

