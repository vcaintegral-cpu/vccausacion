// EGRESOS Y RECIBOS DE PAGO (RP) — motor puro, núcleo global (todas las empresas).
//
// Entrada: los pagos del mes (de cualquier reporte de pagos ya leído), las cuentas por
// pagar de Siigo, el precedente del auxiliar y las reglas que la usuaria enseñó.
// Salida: por cada pago, la propuesta del recibo de pago/egreso de Siigo:
//   - pago_facturas: abono a deuda (DebtPayment) a una o varias facturas causadas en
//     Siigo (FC-1-757…), con el valor de cada una; si no cubre el saldo es un abono.
//   - anticipo: anticipo al proveedor (AdvancePayment), sin factura.
//   - detallado: RP con cuentas (Detailed): débito a la cuenta del concepto (gasto
//     bancario, 4x1000, nómina por pagar, impuestos, seguridad social, tarjeta…) y
//     crédito al banco o caja del pago.
//   - omitir: no genera RP (p. ej. traslados entre cuentas propias).
// Nunca inventa: si falta un dato (factura que no está en las CxP, cuenta, tercero,
// valores que no cuadran) el pago queda «por revisar» con el motivo.
import { roundCOP } from "@/lib/money";

export type TipoEgreso = "por_definir" | "pago_facturas" | "anticipo" | "detallado" | "omitir";

/** Un pago (egreso) leído del reporte de pagos de la empresa. Valor siempre positivo. */
export type MovimientoPago = {
  clave: string;
  fila: number | null;
  fecha: string; // yyyy-MM-dd
  descripcion: string | null;
  tercero: string | null;
  terceroNit: string | null;
  valor: number;
  /** Origen del pago tal como lo escribe la empresa: CORRIENTE, AHORROS, EFECTIVO… */
  cuenta: string | null;
  relacion: string | null;
  aplicacion: string | null;
  observaciones: string | null;
  referencia: string | null;
};

/** Vencimiento de una cuenta por pagar en Siigo. */
export type CuentaPorPagar = {
  prefix: string;
  consecutive: number;
  quote: number;
  dueDate: string | null;
  balance: number;
  providerNit: string | null;
  providerName: string | null;
  /** Factura del proveedor ("FE-7003"), si se conoce. */
  facturaProveedor: string | null;
  /** Identificador de la compra en Siigo a la que corresponde el vencimiento. */
  siigoPurchaseId?: string | null;
};

export type ItemPago = {
  prefix: string;
  consecutive: number;
  quote: number;
  valor: number;
  factura: string | null;
  saldo: number;
  /** Fecha de vencimiento de la CxP (yyyy-MM-dd): Siigo la exige al cruzarla en un RP detallado. */
  vence?: string | null;
  /** El vencimiento ya no está en las CxP sincronizadas de Siigo (pagado o reidentificado). */
  noVigente?: boolean;
};
export type CuentaDetallada = {
  code: string;
  movimiento: "Debit" | "Credit";
  valor: number;
  descripcion: string;
};

export type Propuesta = {
  tipo: TipoEgreso;
  terceroNit: string | null;
  terceroNombre: string | null;
  items: ItemPago[];
  cuentas: CuentaDetallada[];
  /** Forma de pago de Siigo (pago de facturas y anticipos) y cuenta de banco/caja (detallado). */
  paymentTypeId: string | null;
  cuentaBanco: string | null;
  listo: boolean;
  motivos: string[];
  notas: string[];
  /**
   * Grupo de envío: los gastos bancarios (comisiones, IVA bancario, 4x1000) de cada cuenta
   * bancaria se envían juntos en un solo RP por mes ("bancario|CORRIENTE").
   */
  grupo?: string | null;
  /**
   * Ajuste al peso del recibo: valor > 0 = débito (se pagó de más), < 0 = crédito (se pagó
   * de menos). Pago = suma de las facturas + ajuste. Con ajuste, el RP va detallado.
   */
  ajuste?: { valor: number; cuenta: string } | null;
  /** Parte del pago que excede las facturas: anticipo al proveedor (débito, cuenta 1330…). */
  anticipo?: { valor: number; cuenta: string } | null;
  /** Líneas adicionales escritas por la usuaria en un pago de facturas (otras cuentas y valores). */
  lineas?: CuentaDetallada[] | null;
  /** Cuenta por pagar que se cruza en el RP detallado (p. ej. 22050501). */
  cuentaCxp?: string | null;
};

export type ReglaBanco = {
  patron: string;
  cuenta_banco: string | null;
  payment_type_id: string | null;
};
export type ReglaConcepto = {
  patron: string;
  tipo: string | null;
  cuenta_debito: string | null;
  tercero_nit: string | null;
};

export type Tercero = { nit: string; nombre: string };

// ---------------------------------------------------------------------------
// Texto y montos
// ---------------------------------------------------------------------------
const sinTildes = (s: string) => s.normalize("NFD").replace(/[̀-ͯ]/g, "");
export const normalizar = (s: string | null | undefined) =>
  sinTildes(String(s ?? ""))
    .toUpperCase()
    .replace(/[^A-Z0-9]+/g, " ")
    .replace(/\s+/g, " ")
    .trim();

export const soloDigitos = (s: string | null | undefined) => String(s ?? "").replace(/\D/g, "");

/** NIT sin dígito de verificación ("900.470.166-4" → "900470166"). */
export function nitSinDv(nit: string | null | undefined): string {
  const t = String(nit ?? "").trim();
  const m = /^(.*\d)\s*-\s*\d\s*$/.exec(t);
  return soloDigitos(m ? m[1] : t);
}

/**
 * Monto escrito a mano: "$ 1,076,889.89", "$13.000,37", "$11.600", "392725".
 * El último separador seguido de 1 o 2 dígitos es el decimal; los demás son de miles.
 */
export function parseMonto(texto: string | null | undefined): number | null {
  const t = String(texto ?? "").replace(/[^\d.,-]/g, "");
  if (!/\d/.test(t)) return null;
  const neg = t.startsWith("-");
  const limpio = t.replace(/-/g, "");
  const m = /^(.*?)([.,])(\d{1,2})$/.exec(limpio);
  const n = m
    ? Number(`${m[1]!.replace(/[.,]/g, "")}.${m[3]}`)
    : Number(limpio.replace(/[.,]/g, ""));
  if (!Number.isFinite(n)) return null;
  return neg ? -n : n;
}

// ---------------------------------------------------------------------------
// Referencias de factura en el texto ("FE 7003\nFE 7009", "RR-8524, RR-8527 y RR-8546")
// ---------------------------------------------------------------------------
export type RefFactura = { texto: string; prefijo: string; numero: string };

/** Pagos que la empresa marca expresamente sin factura ("N/F", "No tiene factura"). */
export const esSinFactura = (s: string | null | undefined) =>
  /(^|\s)N\s*\/\s*F(\s|$|-)|SIN FACTURA|NO TIENE FACTURA/i.test(String(s ?? ""));

export function refFactura(texto: string): RefFactura | null {
  const t = sinTildes(texto)
    .toUpperCase()
    .replace(/FACT(URA)?\.?|NO\.|N°|#/g, " ")
    .trim();
  // Prefijo (letras y dígitos que empiezan por letra) + número; o solo número largo.
  const m =
    /^([A-Z][A-Z0-9]*?)\s*-?\s*(\d{2,})$/.exec(
      t
        .replace(/\s*-\s*/g, "-")
        .replace(/\s+/g, " ")
        .replace(/-(?=\d+$)/, " ")
        .trim(),
    ) ?? /^([A-Z][A-Z0-9]*)\s+(\d{2,})$/.exec(t);
  if (m)
    return {
      texto: texto.trim(),
      prefijo: m[1]!.replace(/[^A-Z0-9]/g, ""),
      numero: m[2]!.replace(/^0+(?=\d)/, ""),
    };
  const solo = /^(\d{3,})$/.exec(t.replace(/\s+/g, ""));
  return solo
    ? { texto: texto.trim(), prefijo: "", numero: solo[1]!.replace(/^0+(?=\d)/, "") }
    : null;
}

/** Facturas citadas en la relación del pago. */
export function referenciasFactura(texto: string | null | undefined): RefFactura[] {
  const t = String(texto ?? "");
  if (!t.trim() || esSinFactura(t)) return [];
  const piezas = t
    .split(/\r?\n|,|;|\s+[yY]\s+|\s+-\s+(?=[A-Za-z]{1,6}\s*-?\s*\d)/)
    .map((p) => p.trim())
    .filter(Boolean);
  const out: RefFactura[] = [];
  for (const p of piezas) {
    const r = refFactura(p);
    if (r && !out.some((o) => o.prefijo === r.prefijo && o.numero === r.numero)) out.push(r);
  }
  return out;
}

/** "FE-7003" / {prefix:"FE", number:"7003"} → referencia normalizada. */
export function refDeFacturaProveedor(f: string | null | undefined): RefFactura | null {
  const t = String(f ?? "").trim();
  if (!t) return null;
  return refFactura(t);
}

export function mismaFactura(a: RefFactura, b: RefFactura): boolean {
  // La misma factura escrita con el guion en otra posición («A520-1365004» = «A-5201365004»).
  if (a.prefijo + a.numero === b.prefijo + b.numero) return true;
  if (a.numero !== b.numero) return false;
  if (!a.prefijo || !b.prefijo) return true;
  return (
    a.prefijo === b.prefijo || a.prefijo.startsWith(b.prefijo) || b.prefijo.startsWith(a.prefijo)
  );
}

/** Valor de cada factura escrito en las observaciones ("FE 7003 $ 392,725.00"). */
export function montosPorFactura(
  observaciones: string | null | undefined,
  refs: RefFactura[],
): Map<string, number> {
  const out = new Map<string, number>();
  for (const linea of String(observaciones ?? "").split(/\r?\n/)) {
    const m = /\$\s*([\d.,]+)/.exec(linea);
    if (!m) continue;
    const valor = parseMonto(m[1]);
    if (valor == null) continue;
    const antes = linea.slice(0, m.index);
    const r = refs.find((x) => {
      const enLinea = refFactura(antes.replace(/[-–:]+\s*$/, "").trim());
      return enLinea ? mismaFactura(enLinea, x) : soloDigitos(antes).endsWith(x.numero);
    });
    if (r) out.set(`${r.prefijo}|${r.numero}`, valor);
  }
  return out;
}

// ---------------------------------------------------------------------------
// Terceros por nombre
// ---------------------------------------------------------------------------
const PALABRAS_VACIAS = new Set([
  "SAS",
  "S",
  "A",
  "LTDA",
  "SA",
  "DE",
  "LA",
  "EL",
  "Y",
  "CIA",
  "E",
  "S A S",
  "BIC",
  "ZOMAC",
]);
const palabrasNombre = (s: string) =>
  normalizar(s)
    .split(" ")
    .filter((p) => p.length > 1 && !PALABRAS_VACIAS.has(p));

/** NIT del tercero por su nombre: coincidencia exacta o todas las palabras del nombre corto en el largo (única). */
export function nitPorNombre(
  nombre: string | null | undefined,
  terceros: Tercero[],
): string | null {
  const n = normalizar(nombre);
  if (!n) return null;
  const exactos = [
    ...new Set(terceros.filter((t) => normalizar(t.nombre) === n).map((t) => nitSinDv(t.nit))),
  ];
  if (exactos.length === 1) return exactos[0]!;
  const p = palabrasNombre(n);
  if (p.length < 2 && !(p.length === 1 && p[0]!.length >= 6)) return null;
  const candidatos = [
    ...new Set(
      terceros
        .filter((t) => {
          const q = palabrasNombre(t.nombre);
          if (!q.length) return false;
          const [corto, largo] = p.length <= q.length ? [p, q] : [q, p];
          return corto.length >= Math.min(2, largo.length) && corto.every((w) => largo.includes(w));
        })
        .map((t) => nitSinDv(t.nit)),
    ),
  ];
  return candidatos.length === 1 ? candidatos[0]! : null;
}

/**
 * Terceros (NIT → nombre) cuyo nombre empieza por «nombre», que el banco corta a ~15 letras
 * («IMPORTACIONES R», «MIGUEL ANGEL PO», «CAROLINA QUINTE»). Primero por comienzo del nombre completo; si no hay,
 * por palabras (la última como comienzo de otra palabra, sirve si el tercero está con el apellido primero).
 */
export function tercerosPorNombreCortado(
  nombre: string | null | undefined,
  terceros: Tercero[],
): Map<string, string> {
  const n = normalizar(nombre);
  const out = new Map<string, string>();
  if (n.length < 5) return out;
  for (const t of terceros)
    if (normalizar(t.nombre).startsWith(n)) out.set(nitSinDv(t.nit), t.nombre);
  if (out.size) return out;
  const toks = n.split(" ").filter(Boolean);
  if (toks.length < 2) return out;
  const ultimo = toks[toks.length - 1]!;
  const previos = toks.slice(0, -1).filter((w) => w.length > 1 && !PALABRAS_VACIAS.has(w));
  if (!previos.length || (previos.length < 2 && ultimo.length < 4) || ultimo.length < 2) return out;
  for (const t of terceros) {
    const q = normalizar(t.nombre).split(" ").filter(Boolean);
    if (!previos.every((w) => q.includes(w))) continue;
    if (q.filter((w) => !previos.includes(w)).some((w) => w.startsWith(ultimo)))
      out.set(nitSinDv(t.nit), t.nombre);
  }
  return out;
}

/**
 * Entre varios terceros de nombre parecido, el que ya tiene pagos en el histórico de Siigo (y, en nómina, con una
 * cuenta de sueldos 25xx/5105/5205 al débito). Solo si queda uno; si no, null y la usuaria lo elige.
 */
export function desempatarPorHistorial(
  candidatos: Map<string, string>,
  precedente: PrecedenteEgresos | null | undefined,
  nomina: boolean,
  nominaNits?: Set<string>,
): string | null {
  if (candidatos.size < 2 || (!precedente && !nominaNits?.size)) return null;
  const conHistorial = [...candidatos.keys()].filter((nit) => {
    // Nómina: el tercero ya tuvo movimientos de sueldos (25xx/5105/5205) en cualquier comprobante del auxiliar.
    if (nomina && nominaNits?.has(nit)) return true;
    const cuentas = precedente?.porTercero.get(nit);
    if (!cuentas?.size) return false;
    return nomina ? [...cuentas.keys()].some((c) => /^(25|5105|5205|7205)/.test(c)) : true;
  });
  return conHistorial.length === 1 ? conHistorial[0]! : null;
}

/**
 * NIT de un empleado por el nombre que el banco corta (nombre completo o cortado). Solo si queda un único
 * tercero; si no, null (la herramienta pide el tercero y no usa el de otro pago).
 */
export function nitPorNombrePersona(
  nombre: string | null | undefined,
  terceros: Tercero[],
): string | null {
  const exacto = nitPorNombre(nombre, terceros);
  if (exacto) return exacto;
  const c = tercerosPorNombreCortado(nombre, terceros);
  return c.size === 1 ? [...c.keys()][0]! : null;
}

/**
 * Proveedor escrito en la descripción del banco cuando la columna TERCERO del Excel va vacía:
 * «PAGO A PROVE El fortin», «PAGO A PROV SUMINISTROS ELEC S», «PAGO PSE DHL EXPRESS». No aplica a los pagos a la
 * DIAN ni a los operadores de seguridad social (esos son conceptos).
 */
export function proveedorDeDescripcion(descripcion: string | null | undefined): string | null {
  const t = normalizar(descripcion);
  const m =
    /^PAGO A PROV(?:EEDORES?|E)? (.+)$/.exec(t) ??
    /^PAGO PSE (?!DIAN\b|SOI\b|ENLACE\b|PILA\b|APORTES\b)(.+)$/.exec(t) ??
    /^PAGO SV (.+)$/.exec(t) ??
    /^COMPRA EN (.+)$/.exec(t);
  return m && m[1]!.length >= 4 ? m[1]! : null;
}

/** «PAGO A PROVE …», «PAGO PSE …» y «PAGO SV …» son pagos a un proveedor; «COMPRA EN …» es una compra con tarjeta. */
export const esPagoAProveedorDescripcion = (descripcion: string | null | undefined) =>
  /^PAGO (A PROV|PSE|SV)\b/.test(normalizar(descripcion));

/** Palabras que no distinguen al pagado en la descripción del banco. */
const PALABRAS_GENERICAS = new Set([
  "PAGO", "A", "PSE", "SV", "COMPRA", "EN", "DE", "PROVE", "PROV", "PROVEEDOR", "PROVEEDORES",
  "TRANSFERENCIA", "POR", "LA", "EL",
]);

/**
 * «Familia» de una descripción: sus dos primeras palabras distintivas, sin números ni palabras genéricas
 * («TCC SMART CALI JOSE M.» y «TCC SMART BGTA MAZUREN» → «TCC SMART»). Así una regla enseñada una vez sirve a todos
 * los pagos de la misma familia y no solo a uno idéntico.
 */
export function claveFamilia(descripcion: string | null | undefined): string {
  return normalizar(descripcion)
    .replace(/\d+/g, " ")
    .split(" ")
    .filter((w) => w && !PALABRAS_GENERICAS.has(w))
    .slice(0, 2)
    .join(" ");
}

// ---------------------------------------------------------------------------
// Seguridad social de una PERSONA («SS DOÑA CLAUDIA», «SS DON IVAN»)
// ---------------------------------------------------------------------------
const NO_ES_PERSONA_SS = new Set([
  "CUS", "PILA", "PLANILLA", "PLANILLAS", "NOMINA", "EMPLEADOS", "EMPRESA", "MES", "EPS", "ARL", "AFP",
  "CAJA", "PARAFISCALES", "SOI", "ENLACE", "OPERATIVO", "APORTES", "TOTAL", "SALUD", "PENSION", "ENERO",
  "FEBRERO", "MARZO", "ABRIL", "MAYO", "JUNIO", "JULIO", "AGOSTO", "SEPTIEMBRE", "OCTUBRE", "NOVIEMBRE",
  "DICIEMBRE", "SEGURIDAD", "SOCIAL",
]);

/**
 * La relación «SS DOÑA CLAUDIA» / «SS DON IVAN» es la seguridad social de una persona que la empresa paga por
 * cuenta de ella: se ABONA a su cuenta por pagar (o queda como anticipo) y no se lleva a la cuenta 2370 de
 * aportes. «SS CUS: 807454511» (planilla de la empresa) no es una persona. `tratamiento` = trae don/doña/señor.
 */
export function personaDeSeguridadSocial(
  relacion: string | null | undefined,
): { nombre: string; tratamiento: boolean } | null {
  const t = normalizar(relacion);
  const m = /^SS (?:(DONA|DON|SENORA|SENOR|SRA|SR) )?([A-Z]+(?: [A-Z]+){0,3})$/.exec(t);
  if (!m) return null;
  const palabras = m[2]!.split(" ");
  if (palabras.some((w) => NO_ES_PERSONA_SS.has(w))) return null;
  return { nombre: m[2]!, tratamiento: !!m[1] };
}

/** Proveedores (NIT → nombre) con saldo por pagar cuyo nombre contiene todas las palabras de «nombre». */
export function proveedoresConSaldoPorNombre(
  nombre: string,
  cxp: Array<Pick<CuentaPorPagar, "balance" | "providerNit" | "providerName">>,
): Map<string, string> {
  const palabras = normalizar(nombre).split(" ").filter(Boolean);
  const out = new Map<string, string>();
  if (!palabras.length) return out;
  for (const c of cxp) {
    if (!(c.balance > 0.009) || !c.providerNit || !c.providerName) continue;
    const q = normalizar(c.providerName).split(" ");
    if (palabras.every((w) => q.includes(w))) out.set(nitSinDv(c.providerNit), c.providerName);
  }
  return out;
}

const porAntiguedad = (a: CuentaPorPagar, b: CuentaPorPagar) =>
  String(a.dueDate ?? "").localeCompare(String(b.dueDate ?? "")) || a.consecutive - b.consecutive;

const itemDeCxp = (c: CuentaPorPagar, valor: number): ItemPago => ({
  prefix: c.prefix,
  consecutive: c.consecutive,
  quote: c.quote,
  valor: roundCOP(valor),
  factura: c.facturaProveedor ?? `${c.prefix}-${c.consecutive}`,
  saldo: c.balance,
  vence: c.dueDate,
});

/** El pago se abona a las cuentas por pagar del tercero, la más antigua primero. Lo que sobra no se aplica. */
export function abonoEnOrden(
  cxp: CuentaPorPagar[],
  nit: string,
  valor: number,
): { items: ItemPago[]; resto: number } {
  const suyas = cxp
    .filter((c) => c.balance > 0.009 && c.providerNit && nitSinDv(c.providerNit) === nit)
    .sort(porAntiguedad);
  const items: ItemPago[] = [];
  let resto = roundCOP(valor);
  for (const c of suyas) {
    if (resto <= 0.009) break;
    const v = roundCOP(Math.min(c.balance, resto));
    items.push(itemDeCxp(c, v));
    resto = roundCOP(resto - v);
  }
  return { items, resto };
}

/**
 * Aplica el pago a las facturas que cita la RELACIÓN («FE 367», «RR-8524, RR-8527»): cada documento a su factura
 * abierta del tercero, con el valor escrito en observaciones o, si no, el saldo disponible (el resto a la última).
 * Devuelve null si la relación no cita facturas (entonces se aplica por antigüedad). Las citadas que no están
 * abiertas quedan en `faltantes`. Descuenta de `disponible` lo que aplica.
 */
export function asignarPorRelacion<
  T extends {
    prefix: string;
    consecutive: number;
    quote: number;
    due_date: string | null;
    balance: number;
    factura_proveedor: string | null;
    disponible: number;
  },
>(
  relacion: string | null | undefined,
  observaciones: string | null | undefined,
  valor: number,
  abiertas: T[],
): { items: ItemPago[]; faltantes: string[] } | null {
  if (esSinFactura(relacion)) return null;
  const refs = referenciasFactura(relacion);
  if (!refs.length) return null;
  const montos = montosPorFactura(observaciones, refs);
  const items: ItemPago[] = [];
  const faltantes: string[] = [];
  let restante = roundCOP(valor);
  for (const [i, r] of refs.entries()) {
    const c = abiertas
      .filter((x) => {
        const f = refDeFacturaProveedor(x.factura_proveedor);
        return f && mismaFactura(f, r) && x.disponible > 0.009;
      })
      .sort((a, b) => String(a.due_date ?? "").localeCompare(String(b.due_date ?? "")))[0];
    if (!c) {
      faltantes.push(r.texto);
      continue;
    }
    const escrito = montos.get(`${r.prefijo}|${r.numero}`);
    const ultimo = i === refs.length - 1;
    const v = roundCOP(Math.min(c.disponible, escrito ?? (ultimo ? restante : c.disponible), restante));
    if (v <= 0.009) continue;
    items.push({
      prefix: c.prefix,
      consecutive: c.consecutive,
      quote: c.quote,
      valor: v,
      factura: c.factura_proveedor,
      saldo: c.balance,
      vence: c.due_date,
    });
    c.disponible = roundCOP(c.disponible - v);
    restante = roundCOP(restante - v);
  }
  return { items, faltantes };
}

/**
 * Pago sin factura citada que coincide EXACTO (±$1) con el saldo de una factura del tercero, o con el de sus
 * facturas más antiguas sumadas (2 a 8). Nunca inventa: sin coincidencia exacta de valor devuelve null.
 */
export function cruceFacturasPorValor(
  cxp: CuentaPorPagar[],
  nit: string,
  valor: number,
): { items: ItemPago[]; criterio: string; ambiguo?: boolean } | null {
  const suyas = cxp
    .filter((c) => c.balance > 0.009 && c.providerNit && nitSinDv(c.providerNit) === nit)
    .sort(porAntiguedad);
  if (!suyas.length || valor < 1) return null;
  const iguales = suyas.filter((c) => Math.abs(c.balance - valor) <= 1);
  if (iguales.length) {
    const c = iguales[0]!;
    return {
      // Siempre el saldo completo: si el pago es unos centavos menor, la diferencia es ajuste al peso (crédito) y no un
      // abono que deje pendiente una fracción de la factura (FE-219292: saldo 185.211,60, pago 185.211,00).
      items: [itemDeCxp(c, c.balance)],
      criterio: `El saldo de la factura ${c.facturaProveedor ?? `${c.prefix}-${c.consecutive}`} es igual al valor del pago${iguales.length > 1 ? ` (hay ${iguales.length} con ese saldo: se tomó la más antigua)` : ""}.`,
    };
  }
  let acum = 0;
  for (const [i, c] of suyas.slice(0, 8).entries()) {
    acum = roundCOP(acum + c.balance);
    if (i >= 1 && Math.abs(acum - valor) <= 1) {
      const usadas = suyas.slice(0, i + 1);
      return {
        items: usadas.map((x) => itemDeCxp(x, x.balance)),
        criterio: `Las ${usadas.length} facturas más antiguas del tercero suman exactamente el valor del pago.`,
      };
    }
  }
  // Cualquier combinación de 2 a 4 facturas (entre las 15 más antiguas) que sume el pago. Si es única, se cruza;
  // si hay varias, se propone la primera y se avisa para que la usuaria confirme cuál.
  const cands = suyas.slice(0, 15);
  const soluciones: CuentaPorPagar[][] = [];
  const rec = (desde: number, suma: number, el: CuentaPorPagar[]) => {
    if (soluciones.length > 1) return;
    if (el.length >= 2 && Math.abs(suma - valor) <= 1) {
      soluciones.push([...el]);
      return;
    }
    if (el.length === 4 || suma > valor + 1) return;
    for (let k = desde; k < cands.length; k++) rec(k + 1, suma + cands[k]!.balance, [...el, cands[k]!]);
  };
  rec(0, 0, []);
  if (soluciones.length) {
    const usadas = soluciones[0]!;
    return {
      items: usadas.map((x) => itemDeCxp(x, x.balance)),
      criterio:
        soluciones.length === 1
          ? `Las ${usadas.length} facturas ${usadas.map((x) => x.facturaProveedor ?? `${x.prefix}-${x.consecutive}`).join(", ")} suman exactamente el valor del pago (única combinación).`
          : `Hay varias combinaciones de facturas que suman el pago; se propone ${usadas.map((x) => x.facturaProveedor ?? `${x.prefix}-${x.consecutive}`).join(", ")}.`,
      ambiguo: soluciones.length > 1,
    };
  }
  return null;
}

// ---------------------------------------------------------------------------
// Conceptos sin factura (RP detallado)
// ---------------------------------------------------------------------------
export type Concepto = { id: string; etiqueta: string; prueba: RegExp };

/** Conceptos frecuentes de egresos sin factura (se reconocen en la relación o la descripción). */
export const CONCEPTOS: Concepto[] = [
  { id: "4x1000", etiqueta: "Gravamen 4x1000", prueba: /4\s*X\s*1000|GRAVAMEN|GMF|IMPTO GOBIERNO/ },
  {
    id: "iva_bancario",
    etiqueta: "IVA de gastos bancarios",
    prueba: /IVA BANCARIO|^IVA CUOTA|COBRO IVA/,
  },
  {
    id: "gasto_bancario",
    etiqueta: "Gasto bancario",
    prueba:
      /GTO\.? BANCARIO|GASTO BANCARIO|CUOTA PLAN|COMISION|SERVICIO PAGO A PROVEEDORES|CUOTA MANEJO/,
  },
  { id: "nomina", etiqueta: "Nómina", prueba: /^NOM\b|NOMINA|PAGO DE NOMI|LIQUIDACION/ },
  {
    id: "seguridad_social",
    etiqueta: "Seguridad social",
    prueba: /^SS\b|SEGURIDAD SOCIAL|PILA|APORTES/,
  },
  {
    id: "impuestos",
    etiqueta: "Impuestos",
    prueba: /\bDIAN\b|RTE\.? ?FTE|RETENCION|IMPUESTO|INDUSTRIA Y COMERCIO|PREDIAL/,
  },
  {
    id: "tarjeta_credito",
    etiqueta: "Tarjeta de crédito",
    prueba: /^TC\b|TARJETA DE CREDITO|PAGO TC/,
  },
  { id: "cuenta_cobro", etiqueta: "Cuenta de cobro", prueba: /CTA\.? COBRO|CUENTA DE COBRO/ },
  // Gastos que se pagan con o sin factura por pagar: si no cruzan con una factura del tercero, van directo a su cuenta.
  { id: "combustible", etiqueta: "Combustible", prueba: /GASOLINA|COMBUSTIBLE|ACPM|TANQUEO/ },
  {
    id: "flete",
    etiqueta: "Fletes",
    prueba: /\bFLETES?\b|\bTCC\b|COORDINADORA|SERVIENTREGA|INTERRAPIDISIMO|\bENVIA\b/,
  },
  { id: "prestamo", etiqueta: "Préstamo", prueba: /PRESTAMO|CREDITO/ },
];

/** Conceptos que se agrupan en un solo RP mensual por cuenta bancaria. */
export const CONCEPTOS_BANCARIOS = new Set(["gasto_bancario", "iva_bancario", "4x1000"]);

/** Grupo del RP mensual de gastos bancarios de una cuenta («bancario|CORRIENTE»). */
export function grupoBancario(
  conceptoId: string | null,
  cuenta: string | null | undefined,
): string | null {
  const c = normalizar(cuenta);
  return conceptoId && CONCEPTOS_BANCARIOS.has(conceptoId) && c && !/EFECTIVO|CAJA/.test(c)
    ? `bancario|${c}`
    : null;
}

const PISTAS_CUENTA: Record<string, RegExp> = { combustible: /COMBUSTIBLE|GASOLINA/, flete: /FLETE/ };

/**
 * Cuenta de gasto/costo del PUC para un concepto cuando no hay regla ni precedente: la única cuenta de movimiento de
 * las clases 5, 6 o 7 cuyo nombre lo menciona («Combustibles y lubricantes»). Si hay varias, no adivina.
 */
export function cuentaPorNombre(
  conceptoId: string,
  puc: Map<string, string> | undefined,
): string | null {
  const re = PISTAS_CUENTA[conceptoId];
  if (!re || !puc?.size) return null;
  const codigos = [...puc.keys()];
  const hojas = [...puc].filter(
    ([code, nombre]) =>
      /^[567]/.test(code) &&
      re.test(normalizar(nombre)) &&
      !codigos.some((o) => o.length > code.length && o.startsWith(code)),
  );
  return hojas.length === 1 ? hojas[0]![0] : null;
}

/** Cuentas del PUC que parecen de un concepto (para decir cuáles hay cuando no se puede elegir una sola). */
function candidatasConcepto(conceptoId: string | undefined, puc: Map<string, string> | undefined): string {
  const re = conceptoId ? PISTAS_CUENTA[conceptoId] : undefined;
  if (!re || !puc?.size) return "";
  const lista = [...puc]
    .filter(([code, nombre]) => /^[567]/.test(code) && re.test(normalizar(nombre)))
    .map(([code, nombre]) => `${code} ${nombre}`);
  return lista.length
    ? `en el PUC hay ${lista.length} cuenta(s) parecidas (${lista.slice(0, 4).join("; ")}${lista.length > 4 ? "…" : ""}); `
    : "no hay en el PUC una cuenta con ese nombre; ";
}

export function conceptoDe(
  m: Pick<MovimientoPago, "relacion" | "descripcion" | "aplicacion">,
): Concepto | null {
  const textos = [m.relacion, m.aplicacion, m.descripcion].map((t) =>
    normalizar(t).replace(/ X /g, "X"),
  );
  for (const t of textos) {
    if (!t) continue;
    const c = CONCEPTOS.find((k) => k.prueba.test(t) || k.prueba.test(normalizar(t)));
    if (c) return c;
  }
  return null;
}

/**
 * Subconcepto de un pago a la DIAN/impuestos: el destino contable depende de QUÉ se paga (importación, retención,
 * IVA, renta, ICA, predial). La relación manda sobre la descripción. Sin esto, la cuenta elegida una vez para
 * «Impuestos» (p. ej. retención en la fuente) se aplicaba a todos los pagos a la DIAN.
 */
export function subconceptoImpuesto(
  m: Pick<MovimientoPago, "relacion" | "descripcion">,
): string | null {
  const reglas: Array<[string, RegExp]> = [
    ["importacion", /IMPORTACION|ARANCEL|DECLARACION DE IMPORT/],
    ["retencion", /RETENCION|RTE\.? ?FTE|RETEFUENTE|\bRTF\b/],
    ["iva", /\bIVA\b/],
    ["renta", /\bRENTA\b|AUTORRETENCION/],
    ["ica", /\bICA\b|INDUSTRIA Y COMERCIO/],
    ["predial", /PREDIAL/],
  ];
  for (const texto of [m.relacion, m.descripcion]) {
    const t = normalizar(texto);
    if (!t) continue;
    const r = reglas.find(([, re]) => re.test(t));
    if (r) return r[0];
  }
  return null;
}

/** Clave del concepto para aprender y buscar cuentas: «impuestos:importacion» si se distingue el subconcepto. */
export function claveConcepto(
  c: Concepto,
  m: Pick<MovimientoPago, "relacion" | "descripcion">,
): string {
  const sub = c.id === "impuestos" ? subconceptoImpuesto(m) : null;
  return sub ? `${c.id}:${sub}` : c.id;
}

/** Pagos que van a UNA persona distinta cada vez (nómina, liquidaciones, primas): el tercero sale del nombre. */
export function esPagoPorPersona(m: Pick<MovimientoPago, "relacion" | "descripcion">): boolean {
  return /\bNOMIN|\bNOM\b|SALARIO|LIQUIDACION|\bPRIMA\b|CESANTIA|VACACIONES/.test(
    normalizar(`${m.descripcion ?? ""} ${m.relacion ?? ""}`),
  );
}

/** Por qué no se encontró el tercero: ninguno parecido (¿falta crearlo en Siigo?) o varios (elige uno). */
function motivoTercero(nombre: string | null | undefined, ctx: Contexto): string {
  const todos = [
    ...ctx.terceros,
    ...ctx.cxp
      .filter((c) => c.providerNit && c.providerName)
      .map((c) => ({ nit: c.providerNit!, nombre: c.providerName! })),
  ];
  const c = tercerosPorNombreCortado(nombre, todos);
  if (c.size > 1)
    return `hay ${c.size} terceros parecidos (${[...c.values()].slice(0, 4).join("; ")}${c.size > 4 ? "…" : ""}): elige uno y la herramienta lo recordará`;
  return `ninguno de los ${ctx.terceros.length} terceros sincronizados se le parece (¿está creado en Siigo? sincroniza los terceros en Administración)`;
}

/** Palabras de la relación que no son el nombre de una persona. */
const RELACIONES_NO_PERSONA = new Set([
  "NOMINA", "PENDIENTE", "ANTICIPO", "VALIDAR", "VALIDAD", "SALDO", "ABONO", "COSTO", "GASTO", "ARRIENDO",
  "PRIMA", "CESANTIAS", "VACACIONES", "LIQUIDACION", "IMPORTACION", "TARJETA", "PRESTAMO", "CAJA", "BANCO",
]);

const PALABRAS_NOMINA_MES = new Set([
  "NOMINA", "NOM", "ENE", "FEB", "MAR", "ABR", "MAY", "JUN", "JUL", "AGO", "SEP", "SEPT", "OCT", "NOV", "DIC",
  "ENERO", "FEBRERO", "MARZO", "ABRIL", "MAYO", "JUNIO", "JULIO", "AGOSTO", "SEPTIEMBRE", "OCTUBRE", "NOVIEMBRE",
  "DICIEMBRE", "1Q", "2Q",
]);

/** Nombre del empleado en «PAGO A NOMIN Felix Enrique S» / «NOMINA Daniela Maya» (el banco lo corta a ~30 letras). */
export function nombrePersonaDePago(descripcion: string | null | undefined): string | null {
  const n = normalizar(descripcion)
    .replace(/^(PAGO\s+A\s+NOMINA?|PAGO\s+NOMINA?|PAGO\s+DE\s+NOMINA?|NOMINA?|NOM|PAGO\s+A|PAGO)\s+/, "")
    .replace(/[0-9]+/g, " ")
    .replace(/\s+/g, " ")
    .trim();
  return n.length >= 3 ? n : null;
}

/** Patrón con que se guarda y reconoce una regla de concepto aprendida. */
export function patronConcepto(m: Pick<MovimientoPago, "relacion" | "descripcion">): string {
  const ssPersona = personaDeSeguridadSocial(m.relacion);
  if (ssPersona) return `ss_persona:${ssPersona.nombre}`;
  const c = conceptoDe({ ...m, aplicacion: null });
  if (c) return `concepto:${claveConcepto(c, m)}`;
  // Relación escrita como categoría («LIGIA», «IVAN», «COSTO»): se aprende tal cual.
  const rel = normalizar(m.relacion);
  if (
    rel &&
    rel.length <= 30 &&
    !referenciasFactura(m.relacion).length &&
    !esSinFactura(m.relacion) &&
    rel !== "OK"
  )
    return `relacion:${rel}`;
  const familia = claveFamilia(m.descripcion);
  return familia ? `descripcion:${familia}` : patronConceptoAnterior(m);
}

/** Patrón anterior (4 primeras palabras): las reglas ya guardadas con él se siguen reconociendo. */
export function patronConceptoAnterior(m: Pick<MovimientoPago, "relacion" | "descripcion">): string {
  const d = normalizar(m.descripcion)
    .replace(/\d+/g, "")
    .replace(/\s+/g, " ")
    .trim()
    .split(" ")
    .slice(0, 4)
    .join(" ");
  return `descripcion:${d}`;
}

// ---------------------------------------------------------------------------
// Precedente del auxiliar (egresos CE / RP ya registrados en Siigo)
// ---------------------------------------------------------------------------
export type MovAux = {
  voucher: string | null;
  account_code: string | null;
  account_name?: string | null;
  provider_nit: string | null;
  provider_name?: string | null;
  description: string | null;
  detail?: string | null;
  debit: number | null;
  credit: number | null;
};

export type PrecedenteEgresos = {
  /** NIT del tercero → cuenta débito (no CxP) → veces. */
  porTercero: Map<string, Map<string, number>>;
  /** Concepto → cuenta débito → veces. */
  porConcepto: Map<string, Map<string, number>>;
  /** Concepto → NIT del tercero → veces (p. ej. el banco de los gastos bancarios). */
  terceroPorConcepto: Map<string, Map<string, number>>;
  /** Cuentas de caja y bancos usadas en egresos → veces. */
  bancos: Map<string, { nombre: string | null; veces: number }>;
  comprobantes: number;
};

export const esComprobanteEgreso = (v: string | null | undefined) =>
  /^(CE|RP)-/i.test(String(v ?? "").trim());
const esCajaBanco = (c: string) => /^11(05|10|20)/.test(c);
const esCxP = (c: string) => /^(22|2335|2380)/.test(c);

const sumar = <K>(m: Map<K, Map<string, number>>, k: K, c: string) => {
  const x = m.get(k) ?? new Map<string, number>();
  x.set(c, (x.get(c) ?? 0) + 1);
  m.set(k, x);
};

export function aprenderEgresos(movs: MovAux[]): PrecedenteEgresos {
  const porComp = new Map<string, MovAux[]>();
  for (const m of movs) {
    if (!esComprobanteEgreso(m.voucher)) continue;
    const k = String(m.voucher).trim().toUpperCase();
    porComp.set(k, [...(porComp.get(k) ?? []), m]);
  }
  const out: PrecedenteEgresos = {
    porTercero: new Map(),
    porConcepto: new Map(),
    terceroPorConcepto: new Map(),
    bancos: new Map(),
    comprobantes: porComp.size,
  };
  for (const lineas of porComp.values()) {
    for (const l of lineas) {
      const c = String(l.account_code ?? "").trim();
      if (!c) continue;
      if (esCajaBanco(c) && Number(l.credit ?? 0) > 0) {
        const b = out.bancos.get(c) ?? { nombre: l.account_name ?? null, veces: 0 };
        b.veces += 1;
        out.bancos.set(c, b);
        continue;
      }
      if (!(Number(l.debit ?? 0) > 0) || esCxP(c) || esCajaBanco(c)) continue;
      const nit = nitSinDv(l.provider_nit);
      if (nit) sumar(out.porTercero, nit, c);
      const textoMov = { relacion: null, descripcion: `${l.description ?? ""} ${l.detail ?? ""}` };
      const concepto = conceptoDe({ ...textoMov, aplicacion: null });
      if (concepto) {
        sumar(out.porConcepto, claveConcepto(concepto, textoMov), c);
        if (nit) sumar(out.terceroPorConcepto, concepto.id, nit);
      }
    }
  }
  return out;
}

const masUsada = (m: Map<string, number> | undefined): string | null => {
  if (!m?.size) return null;
  const orden = [...m].sort((a, b) => b[1] - a[1]);
  // Solo si es claramente la más usada (≥ 2/3 de los usos).
  const total = orden.reduce((s, [, n]) => s + n, 0);
  return orden[0]![1] / total >= 2 / 3 ? orden[0]![0] : null;
};

// ---------------------------------------------------------------------------
// Propuesta de cada pago
// ---------------------------------------------------------------------------
export type Contexto = {
  cxp: CuentaPorPagar[];
  /** Facturas ya causadas en Siigo (para reconocer las pagadas de contado, sin saldo). */
  causadas?: Array<{
    factura: string;
    nit: string | null;
    siigo: string | null;
    siigoId?: string | null;
  }>;
  terceros: Tercero[];
  bancos: ReglaBanco[];
  conceptos: ReglaConcepto[];
  precedente: PrecedenteEgresos | null;
  /** Cuentas del PUC que existen (para validar las elegidas). */
  puc?: Set<string>;
  /** Cuenta de débito por defecto de cada concepto (perfil de la empresa); va antes del precedente. */
  cuentasConcepto?: Record<string, string> | undefined;
  /** Cuentas del ajuste al peso del recibo y CxP cruzada; tope del ajuste automático. */
  ajustes?: AjustesRecibo;
  /** Cuentas auxiliares de caja y bancos (1105/1110/1120) con su nombre. */
  cuentasBanco?: Array<{ code: string; name: string }>;
  /** NIT (sin DV) de los terceros que ya tuvieron movimientos de sueldos (25xx/5105/5205) en el auxiliar de Siigo. */
  nominaNits?: Set<string>;
  /** Código → nombre de las cuentas del PUC (para reconocer la cuenta de un concepto por su nombre). */
  pucNombres?: Map<string, string>;
};

/** Palabras con que se reconoce la cuenta de cada origen de pago («AHORROS» → AHORRO). */
const palabrasOrigen = (etiqueta: string) => {
  const n = normalizar(etiqueta);
  if (/EFECTIVO|CAJA/.test(n)) return ["CAJA", "EFECTIVO"];
  return n
    .split(" ")
    .filter((w) => w.length >= 4)
    .map((w) => w.replace(/S$/, ""));
};

/**
 * Cuenta de banco/caja de un origen de pago cuando la forma de pago de Siigo no la trae:
 * la única cuenta auxiliar de caja/bancos cuyo nombre contiene el origen (CORRIENTE,
 * AHORRO, DAVIVIENDA, CAJA). Si hay varias, se prefieren las usadas en egresos del auxiliar.
 */
export function cuentaBancoDeOrigen(
  etiqueta: string | null | undefined,
  cuentas: Array<{ code: string; name: string }>,
  usadas?: Map<string, unknown>,
): string | null {
  if (!etiqueta) return null;
  const palabras = palabrasOrigen(etiqueta);
  if (!palabras.length) return null;
  const codigos = new Set(cuentas.map((c) => c.code));
  const hojas = cuentas.filter(
    (c) =>
      /^11(05|10|20)/.test(c.code) &&
      ![...codigos].some((o) => o !== c.code && o.startsWith(c.code)),
  );
  const candidatas = hojas.filter((c) => palabras.some((w) => normalizar(c.name).includes(w)));
  if (candidatas.length === 1) return candidatas[0]!.code;
  const enUso = candidatas.filter((c) => usadas?.has(c.code));
  return enUso.length === 1 ? enUso[0]!.code : null;
}

const TOLERANCIA = 1; // peso

export type AjustesRecibo = {
  debito: string | null;
  credito: string | null;
  cxp: string | null;
  tope: number;
  /** Cuenta de anticipos a proveedores (1330…) para el excedente del pago. */
  anticipo?: string | null;
};

/**
 * Diferencia entre el pago y las facturas elegidas: hasta el tope es ajuste al peso; si se
 * pagó MÁS por encima del tope, el excedente es un anticipo al proveedor.
 */
export function diferenciaDelPago(
  pago: number,
  sumaFacturas: number,
  cuentas: AjustesRecibo | undefined,
): {
  ajuste: { valor: number; cuenta: string } | null;
  anticipo: { valor: number; cuenta: string } | null;
  error: string | null;
} {
  const dif = roundCOP(roundCOP(pago) - roundCOP(sumaFacturas));
  const tope = cuentas?.tope ?? 1000;
  if (dif > tope) {
    if (!cuentas?.anticipo)
      return {
        ajuste: null,
        anticipo: null,
        error: "Falta la cuenta de anticipos a proveedores para el excedente del pago.",
      };
    return { ajuste: null, anticipo: { valor: dif, cuenta: cuentas.anticipo }, error: null };
  }
  const aj = ajusteAlPesoRecibo(pago, sumaFacturas, cuentas);
  if (!aj) return { ajuste: null, anticipo: null, error: null };
  return "valor" in aj
    ? { ajuste: aj, anticipo: null, error: null }
    : { ajuste: null, anticipo: null, error: aj.error };
}

/**
 * Ajuste al peso para que el recibo cuadre con el banco: pago − suma de facturas, dentro
 * del tope. Positivo = débito (se pagó de más, gasto); negativo = crédito (de menos, ingreso).
 */
export function ajusteAlPesoRecibo(
  pago: number,
  sumaFacturas: number,
  cuentas: AjustesRecibo | undefined,
): { valor: number; cuenta: string } | { error: string } | null {
  const dif = roundCOP(roundCOP(pago) - roundCOP(sumaFacturas));
  if (Math.abs(dif) < 0.01) return null;
  const tope = cuentas?.tope ?? 1000;
  if (Math.abs(dif) > tope)
    return {
      error: `La diferencia de ${Math.abs(dif).toLocaleString("es-CO")} supera el tope del ajuste al peso (${tope.toLocaleString("es-CO")}).`,
    };
  const cuenta = dif > 0 ? cuentas?.debito : cuentas?.credito;
  if (!cuenta)
    return {
      error: `Falta la cuenta de ajuste al peso ${dif > 0 ? "débito (gasto)" : "crédito (ingreso)"}.`,
    };
  return { valor: dif, cuenta };
}

export function reglaBanco(
  cuenta: string | null | undefined,
  bancos: ReglaBanco[],
): ReglaBanco | null {
  const k = normalizar(cuenta);
  return bancos.find((b) => normalizar(b.patron) === k) ?? null;
}

/** Cierra un pago de facturas armado por la herramienta: diferencia con el banco, forma de pago y tercero. */
function cerrarPagoFacturas(
  p: Propuesta,
  m: MovimientoPago,
  valor: number,
  ctx: Contexto,
  motivos: string[],
  notas: string[],
) {
  const suma = roundCOP(p.items.reduce((t, x) => t + x.valor, 0));
  const d = diferenciaDelPago(valor, suma, ctx.ajustes);
  if (d.error) motivos.push(d.error);
  if (d.ajuste) {
    if (!ctx.ajustes?.cxp)
      motivos.push("Falta la cuenta por pagar que se cruza en el recibo con ajuste al peso.");
    p.ajuste = d.ajuste;
    p.cuentaCxp = ctx.ajustes?.cxp ?? null;
    notas.push(
      `Ajuste al peso ${d.ajuste.valor > 0 ? "débito" : "crédito"} ${d.ajuste.cuenta}: ${Math.abs(d.ajuste.valor).toLocaleString("es-CO")}.`,
    );
  }
  if (d.anticipo) {
    p.anticipo = d.anticipo;
    notas.push(
      `El excedente de $${d.anticipo.valor.toLocaleString("es-CO")} (más de lo que debe) va en un recibo de anticipo al tercero.`,
    );
  }
  if (!p.paymentTypeId)
    motivos.push(`Falta la forma de pago de Siigo para «${m.cuenta ?? "sin origen"}».`);
  if (!p.terceroNit)
    motivos.push(`No se identificó el NIT de «${m.tercero ?? m.descripcion ?? ""}».`);
  p.listo = motivos.length === 0 && p.items.length > 0;
}

export function proponerEgreso(m: MovimientoPago, ctx: Contexto): Propuesta {
  const motivos: string[] = [];
  const notas: string[] = [];
  const valor = roundCOP(m.valor);
  const banco = reglaBanco(m.cuenta, ctx.bancos);
  let terceroNit = nitSinDv(m.terceroNit) || null;
  if (!terceroNit) {
    const ref = soloDigitos(m.referencia);
    if (ref.length >= 6 && ref.length <= 10 && ctx.terceros.some((t) => nitSinDv(t.nit) === ref))
      terceroNit = ref;
  }
  if (!terceroNit)
    terceroNit = nitPorNombre(m.tercero, [
      ...ctx.terceros,
      ...ctx.cxp
        .filter((c) => c.providerNit && c.providerName)
        .map((c) => ({ nit: c.providerNit!, nombre: c.providerName! })),
    ]);
  // El banco corta los nombres («CARLOS MARIO HE», «PAOLA ANDREA ES»): si la columna TERCERO no coincide exacto con
  // un tercero, se completa por el comienzo del nombre cuando es único; en pagos de nómina de una persona
  // («IVAN NOMINA SEP») se quitan las palabras de nómina y mes y se busca entre quienes tienen cuentas por pagar.
  if (!terceroNit && m.tercero) {
    const todos = [
      ...ctx.terceros,
      ...ctx.cxp
        .filter((c) => c.providerNit && c.providerName)
        .map((c) => ({ nit: c.providerNit!, nombre: c.providerName! })),
    ];
    terceroNit = nitPorNombrePersona(m.tercero, todos);
    if (!terceroNit)
      terceroNit = desempatarPorHistorial(
        tercerosPorNombreCortado(m.tercero, todos),
        ctx.precedente,
        esPagoPorPersona(m),
        ctx.nominaNits,
      );
    if (!terceroNit && esPagoPorPersona(m)) {
      const limpio = normalizar(m.tercero)
        .split(" ")
        .filter((w) => w && !PALABRAS_NOMINA_MES.has(w))
        .join(" ");
      if (limpio) {
        const conSaldo = proveedoresConSaldoPorNombre(limpio, ctx.cxp);
        terceroNit =
          conSaldo.size === 1 ? [...conSaldo.keys()][0]! : nitPorNombrePersona(limpio, ctx.terceros);
      }
    }
  }
  // «NÓM NOV DON IVAN»: la relación dice a quién se le paga; se busca entre quienes tienen cuentas por pagar y, si no
  // hay uno solo, entre los terceros con pagos de sueldos en el histórico.
  if (!terceroNit && esPagoPorPersona(m)) {
    const q = /\b(?:DONA|DON|SENORA|SENOR|SRA|SR)\s+([A-Z]{3,}(?:\s+[A-Z]{3,}){0,2})\s*$/.exec(
      normalizar(m.relacion),
    );
    if (q) {
      const conSaldo = proveedoresConSaldoPorNombre(q[1]!, ctx.cxp);
      terceroNit =
        conSaldo.size === 1
          ? [...conSaldo.keys()][0]!
          : desempatarPorHistorial(conSaldo, ctx.precedente, true, ctx.nominaNits);
    }
  }
  // Nómina y pagos por persona: el tercero es el empleado del nombre que trae la descripción; nunca el de otro pago
  // (ni el guardado en una regla de la relación, ni el que quedó de una propuesta anterior).
  const persona = !m.tercero && esPagoPorPersona(m);
  const nombrePersona = persona ? nombrePersonaDePago(m.descripcion) : null;
  if (persona && nombrePersona) {
    const nitPersona = nitPorNombrePersona(nombrePersona, [
      ...ctx.terceros,
      ...ctx.cxp
        .filter((c) => c.providerNit && c.providerName)
        .map((c) => ({ nit: c.providerNit!, nombre: c.providerName! })),
    ]);
    if (nitPersona) terceroNit = nitPersona;
    else {
      const desempate = desempatarPorHistorial(
        tercerosPorNombreCortado(nombrePersona, [
          ...ctx.terceros,
          ...ctx.cxp
            .filter((c) => c.providerNit && c.providerName)
            .map((c) => ({ nit: c.providerNit!, nombre: c.providerName! })),
        ]),
        ctx.precedente,
        true,
        ctx.nominaNits,
      );
      if (desempate) terceroNit = desempate;
    }
  }
  // Sin columna TERCERO en el Excel, el proveedor viene en la descripción del banco («PAGO A PROVE El fortin»,
  // cortado a ~15 letras): se busca por el comienzo del nombre. Si hay varios, gana el que tiene una cuenta por
  // pagar con el valor exacto del pago; si ninguno, queda sin tercero para que la usuaria lo elija.
  let nombreDerivado: string | null = null;
  let ambiguosDescripcion: string[] = [];
  if (!terceroNit && !m.tercero && !persona) {
    const cand = proveedorDeDescripcion(m.descripcion);
    if (cand) {
      const proveedores = [
        ...ctx.terceros,
        ...ctx.cxp
          .filter((c) => c.providerNit && c.providerName)
          .map((c) => ({ nit: c.providerNit!, nombre: c.providerName! })),
      ];
      const hallados = tercerosPorNombreCortado(cand, proveedores);
      const unico =
        hallados.size === 1
          ? [...hallados][0]!
          : hallados.size > 1
            ? (() => {
                const conCruce = [...hallados].filter(([nit]) =>
                  cruceFacturasPorValor(ctx.cxp, nit, valor),
                );
                if (conCruce.length === 1) return conCruce[0]!;
                // Si solo uno de los candidatos tiene cuentas por pagar abiertas, es el proveedor.
                const conSaldo = [...hallados].filter(([nit]) =>
                  ctx.cxp.some((c) => nitSinDv(c.providerNit) === nit && c.balance > 0.009),
                );
                if (conSaldo.length === 1) return conSaldo[0]!;
                const hist = desempatarPorHistorial(hallados, ctx.precedente, false);
                return hist ? ([hist, hallados.get(hist)!] as [string, string]) : null;
              })()
            : null;
      if (unico) {
        terceroNit = unico[0];
        nombreDerivado = unico[1];
      } else if (hallados.size > 1) ambiguosDescripcion = [...hallados.values()].slice(0, 4);
    }
  }
  const base = (tipo: TipoEgreso): Propuesta => ({
    tipo,
    terceroNit,
    terceroNombre: m.tercero ?? nombrePersona ?? nombreDerivado,
    items: [],
    cuentas: [],
    paymentTypeId: banco?.payment_type_id ?? null,
    cuentaBanco:
      banco?.cuenta_banco ??
      cuentaBancoDeOrigen(m.cuenta, ctx.cuentasBanco ?? [], ctx.precedente?.bancos) ??
      null,
    listo: false,
    motivos,
    notas,
  });

  // 1. Regla enseñada por la usuaria para este concepto.
  const patron = patronConcepto(m);
  // Las reglas guardadas antes de que existiera el concepto (combustible, fletes) están por descripción: se siguen
  // reconociendo por la familia de la descripción y por el patrón de 4 palabras.
  const familiaDesc = claveFamilia(m.descripcion);
  const regla =
    ctx.conceptos.find((r) => r.patron === patron) ??
    (familiaDesc ? ctx.conceptos.find((r) => r.patron === `descripcion:${familiaDesc}`) : undefined) ??
    (patron.startsWith("descripcion:") || patron.startsWith("concepto:")
      ? ctx.conceptos.find((r) => r.patron === patronConceptoAnterior(m))
      : undefined);
  if (regla?.tipo === "omitir") {
    notas.push("No genera recibo de pago (regla aprendida).");
    return { ...base("omitir"), listo: true };
  }

  const texto = [m.relacion, m.aplicacion].filter(Boolean).join(" ");
  const refs = referenciasFactura(m.relacion);
  const concepto = conceptoDe(m);
  const esAnticipo = /ANTICIPO/.test(normalizar(texto));

  // 1a. «Ajuste CC-1-…» en la relación: el ajuste ya está en Siigo como comprobante contable; no lleva recibo de pago.
  if (/\bAJUSTE\s+CC\b/.test(normalizar(m.relacion)) && regla?.tipo !== "detallado") {
    notas.push("La relación cita un ajuste CC que ya está en Siigo: no lleva recibo de pago.");
    return { ...base("omitir"), listo: true };
  }

  // Gastos que van directo a su cuenta cuando no cruzan con una factura por pagar del tercero (fletes, combustible):
  // si la factura citada no está abierta en las cuentas por pagar, no se bloquea el pago.
  const gastoDirecto = concepto?.id === "flete" || concepto?.id === "combustible";
  const refsSinCxp =
    gastoDirecto &&
    refs.length > 0 &&
    !refs.some((r) =>
      ctx.cxp.some((c) => {
        const f = refDeFacturaProveedor(c.facturaProveedor);
        return (
          f &&
          mismaFactura(f, r) &&
          c.balance > 0 &&
          (!terceroNit || nitSinDv(c.providerNit) === terceroNit)
        );
      }),
    );
  // El proveedor de fletes sin tercero en el Excel («TCC SMART CALI…»): el único tercero con cuentas por pagar cuyo
  // nombre empieza por la primera palabra de la descripción (TCC → TCC S.A.S.).
  if (!terceroNit && !m.tercero && concepto?.id === "flete") {
    const primera = claveFamilia(m.descripcion).split(" ")[0] ?? "";
    if (primera.length >= 3) {
      const hallados = new Map<string, string>();
      for (const c of ctx.cxp)
        if (c.providerNit && c.providerName && c.balance > 0.009) {
          const q = normalizar(c.providerName);
          if (q === primera || q.startsWith(`${primera} `))
            hallados.set(nitSinDv(c.providerNit), c.providerName);
        }
      if (hallados.size === 1) {
        terceroNit = [...hallados.keys()][0]!;
        nombreDerivado = [...hallados.values()][0]!;
      }
    }
  }

  // 1c. Relación con el nombre de una persona («LIGIA»): se cruza con las cuentas por pagar de quien tiene ese nombre
  // (valor exacto o la más antigua primero; el excedente va como anticipo). Una regla enseñada manda sobre esto.
  const relPalabra = normalizar(m.relacion);
  if (
    !esAnticipo &&
    !regla &&
    !refs.length &&
    /^[A-Z]{4,}$/.test(relPalabra) &&
    !RELACIONES_NO_PERSONA.has(relPalabra) &&
    !(concepto && (CONCEPTOS_BANCARIOS.has(concepto.id) || concepto.id === "impuestos"))
  ) {
    const candidatos = proveedoresConSaldoPorNombre(relPalabra, ctx.cxp);
    if (candidatos.size === 1) {
      const [nitP, nombreP] = [...candidatos][0]!;
      terceroNit = nitP;
      const cruce = cruceFacturasPorValor(ctx.cxp, nitP, valor);
      const items = cruce ? cruce.items : abonoEnOrden(ctx.cxp, nitP, valor).items;
      if (items.length) {
        const p = base("pago_facturas");
        p.terceroNombre = nombreP;
        p.items = items;
        notas.push(
          `Relación «${m.relacion}»: se cruza con las cuentas por pagar de ${nombreP}${cruce ? ` (${cruce.criterio})` : " (la más antigua primero)"}.`,
        );
        cerrarPagoFacturas(p, m, valor, ctx, motivos, notas);
        return p;
      }
    }
  }

  // 1b. Seguridad social de una PERSONA («SS DOÑA CLAUDIA»): se abona a su cuenta por pagar; no va a 2370.
  const ssPersona = personaDeSeguridadSocial(m.relacion);
  if (ssPersona && !esAnticipo) {
    const candidatos = proveedoresConSaldoPorNombre(ssPersona.nombre, ctx.cxp);
    let nit = regla?.tercero_nit ? nitSinDv(regla.tercero_nit) : null;
    if (!nit && candidatos.size === 1) nit = [...candidatos.keys()][0]!;
    if (!nit && candidatos.size === 0) nit = nitPorNombre(ssPersona.nombre, ctx.terceros);
    if (nit || ssPersona.tratamiento) {
      terceroNit = nit;
      const nombre =
        (nit &&
          (candidatos.get(nit) ?? ctx.terceros.find((t) => nitSinDv(t.nit) === nit)?.nombre)) ||
        ssPersona.nombre;
      if (!nit) {
        const p = base("pago_facturas");
        motivos.push(
          candidatos.size > 1
            ? `«${m.relacion}» es la seguridad social de una persona: se abona a su cuenta por pagar y no va a 2370. Hay varios terceros con «${ssPersona.nombre}» (${[...candidatos.values()].slice(0, 4).join("; ")}): elige uno y la herramienta lo recordará.`
            : `«${m.relacion}» es la seguridad social de una persona: se abona a su cuenta por pagar y no va a 2370. No encontré en Siigo un tercero con cuentas por pagar llamado «${ssPersona.nombre}»: elígelo y la herramienta lo recordará.`,
        );
        return p;
      }
      const { items } = abonoEnOrden(ctx.cxp, nit, valor);
      if (!items.length) {
        const a = base("anticipo");
        a.terceroNombre = nombre;
        notas.push(
          `Seguridad social de ${nombre}: no tiene cuentas por pagar abiertas, queda como anticipo (no va a 2370).`,
        );
        if (!a.paymentTypeId)
          motivos.push(`Falta la forma de pago de Siigo para «${m.cuenta ?? "sin origen"}».`);
        a.listo = motivos.length === 0;
        return a;
      }
      const p = base("pago_facturas");
      p.terceroNombre = nombre;
      p.items = items;
      notas.push(
        `Seguridad social de ${nombre}: se abona a sus cuentas por pagar (la más antigua primero); no va a 2370.`,
      );
      cerrarPagoFacturas(p, m, valor, ctx, motivos, notas);
      return p;
    }
  }

  // 2. Pago de facturas causadas (abono a deuda).
  if (refs.length && !esAnticipo && regla?.tipo !== "detallado" && !refsSinCxp) {
    const p = base("pago_facturas");
    const delTercero = (c: CuentaPorPagar) => !terceroNit || nitSinDv(c.providerNit) === terceroNit;
    const montos = montosPorFactura(m.observaciones, refs);
    const encontradas: Array<{ ref: RefFactura; cxp: CuentaPorPagar }> = [];
    const sinSaldo: string[] = [];
    for (const r of refs) {
      let candidatas = ctx.cxp.filter((c) => {
        const f = refDeFacturaProveedor(c.facturaProveedor);
        return f && mismaFactura(f, r) && delTercero(c) && c.balance > 0;
      });
      // Respaldo: la compra causada en Siigo (FC-1-5712) se busca en las CxP por su número de
      // comprobante, aunque el vencimiento no tenga guardada la factura del proveedor.
      if (!candidatas.length) {
        const nombres = new Set(
          (ctx.causadas ?? [])
            .filter((c) => {
              const f = refDeFacturaProveedor(c.factura);
              return (
                f &&
                mismaFactura(f, r) &&
                (!terceroNit || nitSinDv(c.nit) === terceroNit) &&
                c.siigo
              );
            })
            .map((c) => String(c.siigo).trim().toUpperCase()),
        );
        const idsCompra = new Set(
          (ctx.causadas ?? [])
            .filter((c) => {
              const f = refDeFacturaProveedor(c.factura);
              return (
                f &&
                mismaFactura(f, r) &&
                (!terceroNit || nitSinDv(c.nit) === terceroNit) &&
                c.siigoId
              );
            })
            .map((c) => String(c.siigoId)),
        );
        candidatas = ctx.cxp.filter(
          (c) =>
            (nombres.has(`${c.prefix}-${c.consecutive}`.toUpperCase()) ||
              (!!c.siigoPurchaseId && idsCompra.has(c.siigoPurchaseId))) &&
            c.balance > 0,
        );
      }
      if (candidatas.length === 1) encontradas.push({ ref: r, cxp: candidatas[0]! });
      else if (candidatas.length > 1)
        motivos.push(
          `La factura ${r.texto} coincide con ${candidatas.length} cuentas por pagar; elige la correcta.`,
        );
      else {
        // Sin CxP leídas de Siigo no se puede afirmar que una factura no tiene saldo.
        const causada = !ctx.cxp.length
          ? null
          : (ctx.causadas ?? []).find((c) => {
              const f = refDeFacturaProveedor(c.factura);
              return f && mismaFactura(f, r) && (!terceroNit || nitSinDv(c.nit) === terceroNit);
            });
        if (causada) {
          // Qué trae el reporte de CxP de Siigo para esa compra (diagnóstico para la usuaria).
          const nombre = String(causada.siigo ?? "").toUpperCase();
          const enCxp = nombre
            ? ctx.cxp.filter(
                (c) =>
                  `${c.prefix}-${c.consecutive}`.toUpperCase() === nombre ||
                  (!!causada.siigoId && c.siigoPurchaseId === causada.siigoId),
              )
            : [];
          const detalle = !nombre
            ? ""
            : enCxp.length
              ? `; en el reporte de CxP de Siigo aparece con saldo ${enCxp.map((c) => c.balance.toLocaleString("es-CO")).join(" / ")} y NIT ${enCxp[0]!.providerNit ?? "—"}`
              : "; Siigo no la reporta con saldo por pagar (ni en el reporte de CxP ni en el saldo de la compra)";
          sinSaldo.push(`${r.texto}${causada.siigo ? ` (${causada.siigo}${detalle})` : ""}`);
        } else if (!ctx.cxp.length)
          motivos.push(
            "Aún no se han leído las cuentas por pagar de Siigo: usa «Sincronizar CxP de Siigo».",
          );
        else
          motivos.push(
            `La factura ${r.texto} no está en las cuentas por pagar de Siigo (¿no está causada o es de otro proveedor?).`,
          );
      }
    }
    // Todas causadas y sin saldo: se pagaron en la misma compra (contado); no se hace RP.
    if (!encontradas.length && sinSaldo.length === refs.length) {
      const o = base("omitir");
      motivos.push(
        `${sinSaldo.join(", ")} ya está causada en Siigo sin saldo por pagar (pagada de contado o ya pagada): confirma que no lleva recibo de pago.`,
      );
      return o;
    }
    if (sinSaldo.length)
      motivos.push(`${sinSaldo.join(", ")} está causada en Siigo sin saldo por pagar.`);
    if (!terceroNit && encontradas.length) {
      const nits = [...new Set(encontradas.map((e) => nitSinDv(e.cxp.providerNit)))];
      if (nits.length === 1) p.terceroNit = nits[0]!;
    }
    if (encontradas.length) {
      // Valor de cada factura: el escrito en observaciones; si no, el saldo (y la última recibe el resto).
      let restante = valor;
      const orden = [...encontradas].sort((a, b) =>
        String(a.cxp.dueDate ?? "").localeCompare(String(b.cxp.dueDate ?? "")),
      );
      for (const [i, e] of orden.entries()) {
        const escrito = montos.get(`${e.ref.prefijo}|${e.ref.numero}`);
        const ultimo = i === orden.length - 1;
        const declaradoAbono = /ABONO|PARCIAL/.test(
          normalizar([m.aplicacion, m.observaciones].join(" ")),
        );
        const pagado = roundCOP(escrito ?? (ultimo ? restante : Math.min(e.cxp.balance, restante)));
        restante = roundCOP(restante - pagado);
        // Pago unos centavos menor que el saldo (hasta $1) y no declarado como abono: se aplica el saldo completo y la
        // diferencia va al ajuste al peso crédito; así no queda pendiente una fracción de la factura.
        const v =
          !declaradoAbono &&
          pagado < e.cxp.balance - 0.009 &&
          e.cxp.balance - pagado <= TOLERANCIA
            ? roundCOP(e.cxp.balance)
            : pagado;
        p.items.push({
          prefix: e.cxp.prefix,
          consecutive: e.cxp.consecutive,
          quote: e.cxp.quote,
          valor: v,
          factura: e.ref.texto,
          saldo: e.cxp.balance,
          vence: e.cxp.dueDate,
        });
        if (v > e.cxp.balance + TOLERANCIA)
          motivos.push(
            `Diferencia con la CxP: a ${e.ref.texto} se le pagaron $${v.toLocaleString("es-CO")} y su saldo en Siigo es $${e.cxp.balance.toLocaleString("es-CO")} (¿retención causada que el pago no descontó?). Usa «Analizar diferencia».`,
          );
        else if (v < e.cxp.balance - TOLERANCIA && !declaradoAbono)
          motivos.push(
            `Diferencia con la CxP: a ${e.ref.texto} se le pagaron $${v.toLocaleString("es-CO")} y su saldo en Siigo es $${e.cxp.balance.toLocaleString("es-CO")} (¿retención no causada, descuento o abono?). Usa «Analizar diferencia» o escribe «abono» en la aplicación.`,
          );
        else if (v < e.cxp.balance - TOLERANCIA)
          notas.push(
            `${e.ref.texto}: abono de $${v.toLocaleString("es-CO")} (saldo $${e.cxp.balance.toLocaleString("es-CO")}).`,
          );
      }
      let suma = roundCOP(p.items.reduce((s, x) => s + x.valor, 0));
      // Diferencia con el banco (centavos de las observaciones, redondeos): ajuste al peso
      // dentro del tope, débito si se pagó de más y crédito si se pagó de menos.
      const aj = ajusteAlPesoRecibo(valor, suma, ctx.ajustes);
      if (aj && "valor" in aj && !(aj.valor < 0 && !p.items.length)) {
        if (!ctx.ajustes?.cxp)
          motivos.push("Falta la cuenta por pagar que se cruza en el recibo con ajuste al peso.");
        p.ajuste = aj;
        p.cuentaCxp = ctx.ajustes?.cxp ?? null;
        suma = valor;
        notas.push(
          `Ajuste al peso ${aj.valor > 0 ? "débito" : "crédito"} ${aj.cuenta}: ${Math.abs(aj.valor).toLocaleString("es-CO")} (el recibo va detallado).`,
        );
      } else if (aj && "error" in aj && Math.abs(valor - suma) <= TOLERANCIA && p.items.length) {
        // Sin cuentas de ajuste: los centavos (hasta $1) se llevan a la factura de mayor valor.
        const dif = roundCOP(valor - suma);
        const mayor = p.items.reduce((a, b) => (b.valor > a.valor ? b : a));
        if (mayor.valor + dif <= mayor.saldo + 0.009) {
          mayor.valor = roundCOP(mayor.valor + dif);
          suma = valor;
          notas.push(
            `Ajuste de ${dif.toLocaleString("es-CO")} pesos por centavos en ${mayor.factura ?? "la factura"}.`,
          );
        }
      } else if (aj && "error" in aj) motivos.push(aj.error);
      if (Math.abs(suma - valor) > 0.009)
        motivos.push(
          `Las facturas suman $${suma.toLocaleString("es-CO")} y el pago es $${valor.toLocaleString("es-CO")}${m.aplicacion ? ` (${m.aplicacion})` : ""}.`,
        );
      if (p.items.some((x) => x.valor <= 0))
        motivos.push("Una factura quedaría con valor 0 o negativo.");
    }
    if (!p.paymentTypeId)
      motivos.push(`Falta la forma de pago de Siigo para «${m.cuenta ?? "sin origen"}».`);
    if (!p.terceroNit)
      motivos.push(`No se identificó el NIT de «${m.tercero ?? m.descripcion ?? ""}».`);
    p.listo = motivos.length === 0 && p.items.length > 0;
    return p;
  }

  // 2b. Sin factura citada: si el valor coincide EXACTO con el saldo de una factura del tercero (o con sus
  // facturas más antiguas sumadas), se cruza solo.
  if (
    (!refs.length || refsSinCxp) &&
    !esAnticipo &&
    !persona &&
    terceroNit &&
    (!esSinFactura(m.relacion) || gastoDirecto) &&
    regla?.tipo !== "anticipo" &&
    (!concepto || concepto.id === "cuenta_cobro" || gastoDirecto) &&
    // Una regla «detallado» enseñada por la usuaria se respeta, salvo en una cuenta de cobro (que se paga contra su CxP).
    (regla?.tipo !== "detallado" || concepto?.id === "cuenta_cobro")
  ) {
    const cruce = cruceFacturasPorValor(ctx.cxp, terceroNit, valor);
    if (cruce) {
      const p = base("pago_facturas");
      p.items = cruce.items;
      notas.push(`Cruzado por valor: ${cruce.criterio}`);
      if (cruce.ambiguo)
        motivos.push("Hay varias combinaciones de facturas que suman el pago: confirma cuál.");
      cerrarPagoFacturas(p, m, valor, ctx, motivos, notas);
      return p;
    }
  }

  // 3. Anticipo (sin factura todavía).
  if (esAnticipo || regla?.tipo === "anticipo") {
    const p = base("anticipo");
    // El tercero enseñado para el concepto sirve al pago que no trae el suyo.
    if (!p.terceroNit && !m.tercero && !persona && regla?.tercero_nit)
      p.terceroNit = nitSinDv(regla.tercero_nit);
    if (!p.terceroNit)
      motivos.push(`No se identificó el NIT de «${m.tercero ?? m.descripcion ?? ""}».`);
    if (!p.paymentTypeId)
      motivos.push(`Falta la forma de pago de Siigo para «${m.cuenta ?? "sin origen"}».`);
    p.listo = motivos.length === 0;
    return p;
  }

  // 3b. Pago a un PROVEEDOR (tercero resuelto, con facturas en Siigo o escrito en la descripción «PAGO A PROVE …»),
  // sin relación, concepto ni regla, que no cruzó con ninguna factura por valor: queda como ANTICIPO al proveedor
  // (se cruza después con las facturas que corresponda, p. ej. con el archivo plano). No se adivina una cuenta de
  // gasto con el histórico del tercero.
  const proveedorConFacturas =
    !!terceroNit && ctx.cxp.some((c) => nitSinDv(c.providerNit) === terceroNit);
  if (
    terceroNit &&
    !persona &&
    !concepto &&
    !regla &&
    !refs.length &&
    !String(m.relacion ?? "").trim() &&
    ((nombreDerivado && esPagoAProveedorDescripcion(m.descripcion)) || proveedorConFacturas)
  ) {
    const a = base("anticipo");
    notas.push(
      "No cruza con ninguna factura del proveedor por su valor: queda como anticipo (se cruza luego con las facturas).",
    );
    if (!a.paymentTypeId)
      motivos.push(`Falta la forma de pago de Siigo para «${m.cuenta ?? "sin origen"}».`);
    a.listo = motivos.length === 0;
    return a;
  }

  // 4. Detallado (concepto sin factura): débito a la cuenta del concepto, crédito al banco.
  const p = base("detallado");
  const precedente = ctx.precedente;
  // El histórico del tercero y del concepto también trae líneas de ajuste al peso, de CxP y de anticipos: nunca son
  // el gasto de un pago (DHL terminaba con «53958101 · Ajuste al peso» como cuenta débito).
  const noGasto = new Set(
    [ctx.ajustes?.debito, ctx.ajustes?.credito, ctx.ajustes?.cxp, ctx.ajustes?.anticipo].filter(
      (c): c is string => !!c,
    ),
  );
  const masUsadaGasto = (mapa: Map<string, number> | undefined) =>
    masUsada(
      mapa && new Map([...mapa].filter(([c]) => !noGasto.has(c) && !/^1330/.test(c))),
    );
  let cuenta = regla?.cuenta_debito ?? null;
  if (!cuenta && concepto) cuenta = ctx.cuentasConcepto?.[concepto.id] ?? null;
  if (!cuenta && concepto)
    cuenta = masUsadaGasto(precedente?.porConcepto.get(claveConcepto(concepto, m)));
  if (!cuenta && concepto) cuenta = cuentaPorNombre(concepto.id, ctx.pucNombres);
  if (!cuenta && p.terceroNit) cuenta = masUsadaGasto(precedente?.porTercero.get(p.terceroNit));
  // El tercero aprendido para el concepto (p. ej. el banco de los gastos bancarios) solo se usa
  // cuando el pago no trae su propio tercero (en nómina cada pago es de un empleado distinto).
  if (!p.terceroNit && !m.tercero && !persona)
    p.terceroNit =
      regla?.tercero_nit ??
      (concepto ? masUsada(precedente?.terceroPorConcepto.get(concepto.id)) : null);
  if (esSinFactura(m.relacion) && !regla?.cuenta_debito && !(gastoDirecto && cuenta))
    motivos.push(
      "Pago sin factura (N/F): confirma la cuenta del gasto o si la factura llegará después.",
    );
  if (/VALIDA[RD]/.test(normalizar(m.relacion)))
    motivos.push(`La relación dice «${m.relacion}»: confirma la factura antes de enviar.`);
  if (!cuenta)
    motivos.push(
      `Falta la cuenta débito${concepto ? ` de «${concepto.etiqueta}»` : ""}: ${candidatasConcepto(concepto?.id, ctx.pucNombres)}elígela una vez y la herramienta la recordará.`,
    );
  else if (ctx.puc && !ctx.puc.has(cuenta)) {
    // El histórico de Siigo puede traer la cuenta de mayor nivel (p. ej. 530530) y el PUC tener solo
    // la subcuenta de movimiento: si hay una sola, se usa; si hay varias, se listan para elegir.
    const hijas = [...ctx.puc].filter((c) => c.length > cuenta!.length && c.startsWith(cuenta!));
    if (hijas.length === 1) cuenta = hijas[0]!;
    else
      motivos.push(
        hijas.length
          ? `La cuenta ${cuenta} tiene subcuentas (${hijas.slice(0, 4).join(", ")}${hijas.length > 4 ? "…" : ""}): elige una y la herramienta la recordará.`
          : `La cuenta ${cuenta} no está en el PUC sincronizado.`,
      );
  }
  if (!p.cuentaBanco)
    motivos.push(`Falta la cuenta de banco/caja de «${m.cuenta ?? "sin origen"}».`);
  if (!p.terceroNit)
    motivos.push(
      ambiguosDescripcion.length
        ? `El proveedor de la descripción («${proveedorDeDescripcion(m.descripcion)}») puede ser varios terceros: ${ambiguosDescripcion.join("; ")}. Elige uno.`
        : `Falta el tercero del pago${m.tercero || nombrePersona ? ` «${m.tercero ?? nombrePersona}»: ${motivoTercero(m.tercero ?? nombrePersona, ctx)}` : ""}.`,
    );
  if (cuenta && p.cuentaBanco) {
    const desc = String(m.descripcion ?? concepto?.etiqueta ?? "Egreso").slice(0, 100);
    p.cuentas = [
      { code: cuenta, movimiento: "Debit", valor, descripcion: desc },
      { code: p.cuentaBanco, movimiento: "Credit", valor, descripcion: desc },
    ];
  }
  if (concepto) notas.push(`Concepto: ${concepto.etiqueta}.`);
  const grupo = grupoBancario(concepto?.id ?? null, m.cuenta);
  if (grupo) {
    p.grupo = grupo;
    notas.push(`Va en el RP único de gastos bancarios de ${normalizar(m.cuenta)} del mes.`);
  }
  p.listo = motivos.length === 0 && p.cuentas.length === 2;
  return p;
}

// ---------------------------------------------------------------------------
// Payload del recibo de pago/egreso para Siigo (POST /v1/payment-receipts)
// ---------------------------------------------------------------------------
export function payloadRecibo(
  m: Pick<MovimientoPago, "fecha" | "descripcion" | "relacion" | "valor">,
  p: Propuesta,
  documentId: number,
  /**
   * Referencia única y estable del pago (p. ej. el id del egreso). Dos pagos legítimos
   * idénticos (mismo tercero, valor, fecha y cuentas) no se confunden en Siigo
   * («duplicated_document»), y el reintento de un mismo pago sigue siendo idéntico.
   */
  referencia?: string | null,
  /** Cuenta contable → id del impuesto en Siigo: Siigo exige «tax.id» en líneas de cuentas de impuestos. */
  impuestos?: Map<string, number> | null,
): Record<string, unknown> {
  // El excedente como anticipo va en su propio recibo (payloadAnticipo): este recibo es
  // por lo pagado a las facturas, ajuste y otras líneas.
  const valor = roundCOP(m.valor - (p.tipo === "pago_facturas" ? (p.anticipo?.valor ?? 0) : 0));
  const conImpuesto = (code: string) => {
    const id = impuestos?.get(String(code));
    return id ? { tax: { id } } : {};
  };
  const ref = referencia ? ` · Ref ${referencia}` : "";
  const observaciones =
    [m.descripcion, m.relacion]
      .filter(Boolean)
      .join(" · ")
      .replace(/\s+/g, " ")
      .slice(0, 250 - ref.length) + ref;
  const supplier = { identification: String(p.terceroNit ?? ""), branch_office: 0 };
  if (
    p.tipo === "pago_facturas" &&
    ((p.ajuste && Math.abs(p.ajuste.valor) >= 0.01) || (p.lineas ?? []).length > 0)
  ) {
    // Con ajuste al peso: RP detallado. Débito a la CxP cruzando cada vencimiento (crédito si
    // es un saldo a favor), el ajuste y el crédito al banco por lo pagado.
    const items: Array<Record<string, unknown>> = p.items.map((i) => ({
      account: { code: String(p.cuentaCxp ?? ""), movement: i.valor >= 0 ? "Debit" : "Credit" },
      due: {
        prefix: i.prefix,
        consecutive: i.consecutive,
        quote: i.quote,
        ...(i.vence ? { date: String(i.vence).slice(0, 10) } : {}),
      },
      description: `Pago ${i.factura ?? `${i.prefix}-${i.consecutive}`}`.slice(0, 100),
      value: roundCOP(Math.abs(i.valor)),
    }));
    if (p.ajuste && Math.abs(p.ajuste.valor) >= 0.01)
      items.push({
        account: { code: p.ajuste.cuenta, movement: p.ajuste.valor > 0 ? "Debit" : "Credit" },
        description: "Ajuste al peso",
        value: roundCOP(Math.abs(p.ajuste.valor)),
      });
    for (const l of p.lineas ?? [])
      items.push({
        account: { code: l.code, movement: l.movimiento },
        ...conImpuesto(l.code),
        description: (l.descripcion || "Otra línea").slice(0, 100),
        value: roundCOP(l.valor),
      });
    items.push({
      account: { code: String(p.cuentaBanco ?? ""), movement: "Credit" },
      description: observaciones.slice(0, 100) || "Pago",
      value: valor,
    });
    return {
      document: { id: documentId },
      date: m.fecha,
      type: "Detailed",
      supplier,
      items,
      observations: observaciones,
    };
  }
  if (p.tipo === "pago_facturas")
    return {
      document: { id: documentId },
      date: m.fecha,
      type: "DebtPayment",
      supplier,
      items: p.items.map((i) => ({
        due: { prefix: i.prefix, consecutive: i.consecutive, quote: i.quote },
        value: roundCOP(i.valor),
      })),
      payment: { id: Number(p.paymentTypeId), value: valor },
      observations: observaciones,
    };
  if (p.tipo === "anticipo")
    return {
      document: { id: documentId },
      date: m.fecha,
      type: "AdvancePayment",
      supplier,
      payment: { id: Number(p.paymentTypeId), value: valor },
      observations: observaciones,
    };
  if (p.tipo === "detallado")
    return {
      document: { id: documentId },
      date: m.fecha,
      type: "Detailed",
      supplier,
      items: p.cuentas.map((c) => ({
        account: { code: c.code, movement: c.movimiento },
        ...conImpuesto(c.code),
        description: c.descripcion,
        value: roundCOP(c.valor),
      })),
      observations: observaciones,
    };
  throw new Error("Este egreso no genera recibo de pago en Siigo.");
}

/**
 * Recibo de ANTICIPO por el excedente de un pago de facturas (Siigo no admite la cuenta de
 * anticipos sin vencimiento dentro del recibo detallado): AdvancePayment al proveedor con
 * la misma forma de pago (banco). Junto con el recibo de las facturas suma lo pagado.
 */
export function payloadAnticipo(
  m: Pick<MovimientoPago, "fecha" | "descripcion" | "relacion">,
  p: Propuesta,
  documentId: number,
  referencia?: string | null,
): Record<string, unknown> | null {
  if (p.tipo !== "pago_facturas" || !p.anticipo || p.anticipo.valor < 0.01) return null;
  const ref = referencia ? ` · Ref ${referencia}-A` : "";
  const obs = `Anticipo (excedente) · ${[m.descripcion, m.relacion].filter(Boolean).join(" · ")}`
    .replace(/\s+/g, " ")
    .slice(0, 250 - ref.length);
  return {
    document: { id: documentId },
    date: m.fecha,
    type: "AdvancePayment",
    supplier: { identification: String(p.terceroNit ?? ""), branch_office: 0 },
    payment: { id: Number(p.paymentTypeId), value: roundCOP(p.anticipo.valor) },
    observations: obs + ref,
  };
}

/** Neto de las líneas adicionales: débitos − créditos (lo que suman al pago). */
export function netoLineas(lineas: CuentaDetallada[] | null | undefined): number {
  return roundCOP(
    (lineas ?? []).reduce(
      (s, l) => s + (l.movimiento === "Debit" ? 1 : -1) * Number(l.valor || 0),
      0,
    ),
  );
}

/** Validaciones antes de enviar (además de `listo`). */
export function erroresAntesDeEnviar(
  m: Pick<MovimientoPago, "valor" | "fecha">,
  p: Propuesta,
): string[] {
  const e: string[] = [];
  const valor = roundCOP(m.valor);
  if (!/^\d{4}-\d{2}-\d{2}$/.test(m.fecha)) e.push("Fecha inválida.");
  if (!p.terceroNit) e.push("Falta el NIT del tercero.");
  if (p.tipo === "pago_facturas") {
    if (!p.items.length) e.push("No hay facturas a las que aplicar el pago.");
    const suma = roundCOP(p.items.reduce((s, i) => s + i.valor, 0));
    const ajuste = roundCOP(p.ajuste?.valor ?? 0);
    const anticipo = roundCOP(p.anticipo?.valor ?? 0);
    const otras = netoLineas(p.lineas);
    if (Math.abs(suma + ajuste + anticipo + otras - valor) > 0.009)
      e.push(
        `Las facturas suman ${suma.toLocaleString("es-CO")}${otras ? `, las otras líneas ${otras.toLocaleString("es-CO")}` : ""}${ajuste ? `, el ajuste al peso ${ajuste.toLocaleString("es-CO")}` : ""}${anticipo ? `, el anticipo ${anticipo.toLocaleString("es-CO")}` : ""} y el pago es ${valor.toLocaleString("es-CO")}.`,
      );
    for (const l of p.lineas ?? []) {
      if (!l.code) e.push("Una línea adicional no tiene cuenta.");
      if (!(Number(l.valor) > 0)) e.push(`La línea de la cuenta ${l.code || "—"} no tiene valor.`);
    }
    if (ajuste && !p.ajuste?.cuenta) e.push("Falta la cuenta del ajuste al peso.");
    if (anticipo && !p.paymentTypeId)
      e.push("Falta la forma de pago de Siigo para el recibo de anticipo del excedente.");
    if ((ajuste || (p.lineas ?? []).length) && p.items.some((i) => !i.vence))
      e.push(
        "Falta la fecha de vencimiento de una factura (Siigo la exige en el recibo detallado): sincroniza las CxP y vuelve a proponer.",
      );
    if (ajuste || (p.lineas ?? []).length) {
      if (!p.cuentaCxp) e.push("Falta la cuenta por pagar que se cruza en el recibo detallado.");
      if (!p.cuentaBanco) e.push("Falta la cuenta de banco/caja del recibo detallado.");
    }
    for (const i of p.items) {
      if (Math.abs(Number(i.valor)) < 0.01)
        e.push(`${i.factura ?? `${i.prefix}-${i.consecutive}`}: quita la factura con valor 0.`);
      if (i.noVigente)
        e.push(
          `${i.factura ?? `${i.prefix}-${i.consecutive}`} (${i.prefix}-${i.consecutive}) ya no está en las cuentas por pagar de Siigo: vuelve a elegir la factura.`,
        );
    }
    for (const i of p.items)
      if (i.valor > i.saldo + 0.009)
        e.push(
          `${i.factura ?? `${i.prefix}-${i.consecutive}`}: el valor supera el saldo en Siigo.`,
        );
  }
  if (
    (p.tipo === "anticipo" ||
      (p.tipo === "pago_facturas" && !p.ajuste?.valor && !(p.lineas ?? []).length)) &&
    !p.paymentTypeId
  )
    e.push("Falta la forma de pago de Siigo.");
  if (p.tipo === "detallado") {
    const d = roundCOP(
      p.cuentas.filter((c) => c.movimiento === "Debit").reduce((s, c) => s + c.valor, 0),
    );
    const c = roundCOP(
      p.cuentas.filter((x) => x.movimiento === "Credit").reduce((s, x) => s + x.valor, 0),
    );
    if (!p.cuentas.length) e.push("Faltan las cuentas del recibo detallado.");
    // El banco/caja sale por lo pagado; débitos y créditos (incluidas otras líneas) cuadran.
    const banco = roundCOP(
      p.cuentas
        .filter((x) => x.movimiento === "Credit" && (!p.cuentaBanco || x.code === p.cuentaBanco))
        .reduce((s, x) => s + x.valor, 0),
    );
    if (Math.abs(d - c) > 0.009) e.push("Débitos y créditos del recibo no cuadran.");
    else if (Math.abs((p.cuentaBanco ? banco : d) - valor) > 0.009)
      e.push("El crédito al banco/caja no es el valor del pago.");
    if (p.cuentas.some((x) => !x.code || !(Number(x.valor) > 0)))
      e.push("Hay una línea sin cuenta o sin valor.");
  }
  if (p.tipo === "omitir" || p.tipo === "por_definir")
    e.push("Este egreso no genera recibo de pago.");
  return e;
}

/**
 * El reporte de CxP de Siigo puede traer el mismo vencimiento (prefijo, consecutivo, cuota)
 * más de una vez: repetido entre páginas (se toma una vez) o partido por centro de costo
 * (se suman los saldos). Así cada vencimiento queda en una sola fila.
 */
export function unirVencimientos<
  T extends {
    prefix: string;
    consecutive: number;
    quote: number;
    balance: number;
    cost_center: string | null;
    provider_nit: string | null;
  },
>(filas: T[]): T[] {
  const porClave = new Map<string, { fila: T; firmas: Set<string> }>();
  for (const f of filas) {
    const k = `${f.prefix.toUpperCase()}|${f.consecutive}|${f.quote}`;
    const firma = `${f.balance}|${f.cost_center ?? ""}|${f.provider_nit ?? ""}`;
    const previo = porClave.get(k);
    if (!previo) {
      porClave.set(k, { fila: { ...f }, firmas: new Set([firma]) });
      continue;
    }
    if (previo.firmas.has(firma)) continue; // repetido
    previo.firmas.add(firma);
    previo.fila.balance = Math.round((previo.fila.balance + f.balance) * 100) / 100;
  }
  return [...porClave.values()].map((x) => x.fila);
}

/** Referencia del RP único de gastos bancarios: «G» + 8 primeros del menor id de sus movimientos. */
export function referenciaGrupo(ids: string[]): string {
  return `G${String([...ids].sort()[0] ?? "").slice(0, 8)}`;
}

/**
 * Marcas «Ref …» con que se envió un egreso a Siigo, leídas de lo que se guardó al enviarlo
 * (un recibo, o las partes pago/anticipo). Sin marca no se puede buscar el recibo en Siigo.
 */
export function marcasDeReferencia(siigoPayload: unknown): string[] {
  const p = (siigoPayload ?? {}) as {
    observations?: unknown;
    partes?: Array<{ payload?: { observations?: unknown } }>;
  };
  const textos = [p.observations, ...(p.partes ?? []).map((x) => x?.payload?.observations)];
  const marcas = new Set<string>();
  for (const t of textos) {
    const m = /Ref (G?[0-9a-f]{8})(?![0-9a-f])/i.exec(typeof t === "string" ? t : "");
    if (m) marcas.add(`Ref ${m[1]}`);
  }
  return [...marcas];
}

/**
 * RP detallado único con los gastos bancarios del mes de una cuenta bancaria: un débito
 * por movimiento (cuenta del concepto, con su fecha y descripción) y un solo crédito al
 * banco por el total. Un solo tercero (el más usado en los movimientos).
 */
export function payloadReciboAgrupado(
  movimientos: Array<{
    fecha: string;
    descripcion: string | null;
    valor: number;
    propuesta: Propuesta;
  }>,
  documentId: number,
  fecha: string,
  etiqueta: string,
  /** Cuenta contable → id del impuesto en Siigo (p. ej. el IVA bancario en 2408). */
  impuestos?: Map<string, number> | null,
  /** Marca para reconocer el recibo en Siigo si la respuesta se pierde (ver marcasDeReferencia). */
  referencia?: string | null,
): { payload: Record<string, unknown>; total: number; errores: string[] } {
  const errores: string[] = [];
  const bancos = [...new Set(movimientos.map((m) => m.propuesta.cuentaBanco).filter(Boolean))];
  if (bancos.length !== 1)
    errores.push(
      bancos.length
        ? `Los movimientos tienen distintas cuentas de banco (${bancos.join(", ")}).`
        : `Falta la cuenta de banco de «${etiqueta}».`,
    );
  const conteo = new Map<string, number>();
  for (const m of movimientos)
    if (m.propuesta.terceroNit)
      conteo.set(m.propuesta.terceroNit, (conteo.get(m.propuesta.terceroNit) ?? 0) + 1);
  const tercero = [...conteo].sort((a, b) => b[1] - a[1])[0]?.[0] ?? null;
  if (!tercero) errores.push("Falta el tercero (el banco o la empresa) de los gastos bancarios.");
  const items: Array<Record<string, unknown>> = [];
  for (const m of movimientos) {
    const debito = m.propuesta.cuentas.find((c) => c.movimiento === "Debit");
    if (!debito) {
      errores.push(`${m.fecha} ${m.descripcion ?? ""}: falta la cuenta débito.`);
      continue;
    }
    const tax = impuestos?.get(debito.code);
    items.push({
      account: { code: debito.code, movement: "Debit" },
      ...(tax ? { tax: { id: tax } } : {}),
      description: `${m.fecha} ${m.descripcion ?? ""}`.trim().slice(0, 100),
      value: roundCOP(m.valor),
    });
  }
  const total = roundCOP(movimientos.reduce((s, m) => s + roundCOP(m.valor), 0));
  items.push({
    account: { code: bancos[0] ?? "", movement: "Credit" },
    description: `Gastos bancarios ${etiqueta} ${fecha.slice(0, 7)}`,
    value: total,
  });
  return {
    payload: {
      document: { id: documentId },
      date: fecha,
      type: "Detailed",
      supplier: { identification: String(tercero ?? ""), branch_office: 0 },
      items,
      observations: `Gastos bancarios ${etiqueta} ${fecha.slice(0, 7)}: ${movimientos.length} movimientos (comisiones, IVA bancario, 4x1000).${referencia ? ` · Ref ${referencia}` : ""}`,
    },
    total,
    errores,
  };
}

/**
 * Saldos vigentes de las facturas de un pago revisado a mano: se actualizan con las CxP
 * sincronizadas de Siigo (p. ej. después de corregir una retención en Siigo), sin cambiar lo
 * que eligió la usuaria. Devuelve la propuesta actualizada y si cambió algún saldo.
 */
export function refrescarSaldos(
  p: Propuesta,
  cxp: Array<
    Pick<CuentaPorPagar, "prefix" | "consecutive" | "quote" | "balance"> & {
      dueDate?: string | null;
      facturaProveedor?: string | null;
      providerNit?: string | null;
    }
  >,
): { propuesta: Propuesta; cambio: boolean } {
  if (p.tipo !== "pago_facturas" || !p.items?.length) return { propuesta: p, cambio: false };
  const vigente = new Map(cxp.map((c) => [`${c.prefix}|${c.consecutive}|${c.quote}`, c]));
  let cambio = false;
  // Las facturas con valor 0 sobran (Siigo las rechaza: «invalid_amount»).
  const items = p.items
    .filter((i) => {
      if (Math.abs(Number(i.valor)) >= 0.01) return true;
      cambio = true;
      return false;
    })
    .map((i) => {
      let c = vigente.get(`${i.prefix}|${i.consecutive}|${i.quote}`);
      if (!c) {
        // Vencimiento con su identificación vieja (p. ej. FC-1-5667): se busca la misma factura
        // del proveedor del mismo tercero entre las CxP vigentes.
        const ref = refFactura(String(i.factura ?? ""));
        const candidatas = ref
          ? cxp.filter((x) => {
              const f = refDeFacturaProveedor(x.facturaProveedor ?? null);
              return (
                f &&
                mismaFactura(f, ref) &&
                (!p.terceroNit || !x.providerNit || nitSinDv(x.providerNit) === p.terceroNit)
              );
            })
          : [];
        if (candidatas.length === 1) c = candidatas[0]!;
      }
      if (
        c &&
        `${c.prefix}|${c.consecutive}|${c.quote}` !== `${i.prefix}|${i.consecutive}|${i.quote}`
      ) {
        cambio = true;
        return {
          ...i,
          prefix: c.prefix,
          consecutive: c.consecutive,
          quote: c.quote,
          saldo: Number(c.balance),
          vence: c.dueDate ?? i.vence ?? null,
          noVigente: false,
        };
      }
      if (!c) {
        if (i.noVigente) return i;
        cambio = true;
        return { ...i, noVigente: true };
      }
      const saldo = Number(c.balance);
      const vence = c.dueDate ?? i.vence ?? null;
      if (Math.abs(saldo - Number(i.saldo)) < 0.005 && vence === (i.vence ?? null) && !i.noVigente)
        return i;
      cambio = true;
      return { ...i, saldo, vence, noVigente: false };
    });
  // Si dos líneas quedaron sobre el mismo vencimiento, se unen en una sola.
  const unidas: ItemPago[] = [];
  for (const i of items) {
    const igual = unidas.find(
      (u) => u.prefix === i.prefix && u.consecutive === i.consecutive && u.quote === i.quote,
    );
    if (!igual) unidas.push({ ...i });
    else {
      igual.valor = roundCOP(igual.valor + i.valor);
      cambio = true;
    }
  }
  return { propuesta: cambio ? { ...p, items: unidas } : p, cambio };
}

/** Impuesto del catálogo de Siigo (/v1/taxes). */
export type ImpuestoSiigo = {
  id?: number | string;
  name?: string;
  type?: string;
  percentage?: number;
  active?: boolean;
  account?: { code?: string | number } | string | number;
  accounting_account?: { code?: string | number } | string | number;
  account_code?: string | number;
};

const cuentaDeImpuesto = (t: ImpuestoSiigo) => {
  for (const v of [t.account, t.accounting_account, t.account_code]) {
    if (v == null) continue;
    const c = typeof v === "object" ? v.code : v;
    if (c != null && String(c).trim()) return String(c).trim();
  }
  return "";
};

/**
 * Impuesto de Siigo de una cuenta de retenciones o IVA que no está vinculada en el catálogo
 * de la empresa (p. ej. 1355 «anticipo de retención», el lado de ventas del impuesto):
 * 1. el impuesto cuya cuenta es esa; 2. el del tipo de la cuenta (1355 15/2365 retefuente,
 * 1355 17/2367 reteIVA, 1355 18/2368 reteICA, 2408 IVA) con la tarifa del nombre de la
 * cuenta («… 1%», «(1,104%)»); si hay varios, el de nombre más parecido. Sin tarifa en el
 * nombre o sin candidato, null (nunca adivina).
 */
export function impuestoParaCuenta(
  codigo: string,
  nombreCuenta: string | null,
  impuestos: ImpuestoSiigo[],
): number | null {
  const activos = impuestos.filter((t) => t.active !== false && t.id != null);
  const exacto = activos.filter((t) => cuentaDeImpuesto(t) === codigo);
  if (exacto.length === 1) return Number(exacto[0]!.id);
  const tipo = /^(135517|2367)/.test(codigo)
    ? /RETE ?IVA|RETENCION.*IVA/
    : /^(135518|2368)/.test(codigo)
      ? /RETE ?ICA|RETENCION.*ICA|INDUSTRIA/
      : /^(1355|2365)/.test(codigo)
        ? /RETE ?FUENTE|RETEFUENTE|RETENCION.*FUENTE|RENTA/
        : /^2408/.test(codigo)
          ? /^IVA/
          : null;
  if (!tipo) return null;
  const n = normalizar(nombreCuenta);
  // La tarifa se lee del nombre original (normalizar quita «%», «,» y «.»).
  const crudo = String(nombreCuenta ?? "");
  const tarifas = [...crudo.matchAll(/(\d+(?:[.,]\d+)?)\s*%/g)].map((m) =>
    Number(m[1]!.replace(",", ".")),
  );
  const tarifa = tarifas.at(-1);
  if (tarifa == null || !Number.isFinite(tarifa)) return null;
  const cands = activos.filter((t) => {
    const p = Number(t.percentage);
    const esTipo = tipo.test(normalizar(`${t.type ?? ""} ${t.name ?? ""}`));
    // ReteICA puede venir en porcentaje o en por mil.
    return esTipo && (Math.abs(p - tarifa) < 0.0005 || Math.abs(p - tarifa * 10) < 0.0005);
  });
  if (!cands.length) return null;
  const palabras = new Set(n.split(/[^A-Z0-9]+/).filter((w) => w.length > 3));
  const puntaje = (t: ImpuestoSiigo) =>
    normalizar(t.name)
      .split(/[^A-Z0-9]+/)
      .filter((w) => palabras.has(w)).length;
  return Number(cands.sort((a, b) => puntaje(b) - puntaje(a))[0]!.id);
}

/** Cuentas de las líneas del recibo que Siigo puede exigir con impuesto (tax.id). */
export function cuentasConImpuesto(p: Propuesta): string[] {
  const codigos = [
    ...p.cuentas.map((c) => c.code),
    ...(p.lineas ?? []).map((l) => l.code),
    p.ajuste?.cuenta ?? "",
  ];
  return [...new Set(codigos.filter((c) => /^(1355|2365|2367|2368|2408)/.test(String(c))))];
}
