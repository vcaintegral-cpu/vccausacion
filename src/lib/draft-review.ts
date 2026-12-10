import { sourceFromRaw, sourceErrors, compareSource } from "@/lib/source-values";
// Revisión masiva de borradores: lee la recomendación REAL almacenada por el motor
// de causación (journal_lines) y ejecuta aprobación y causación por factura,
// sin crear una segunda lógica contable.
import { supabase } from "@/lib/db-contextual";
import { estadoUnico, findExistingInvoice, type EstadoFactura } from "@/lib/invoice-duplicates";
import { isPayableCode, learnPayableAccount } from "@/lib/payable-account";
import { isValidExpenseAccount, isValidPurchaseAccount } from "@/lib/provider-rules";
import { EPS_COP, toCents } from "@/lib/money";

export type DraftInvoice = {
  source_override?: import("@/lib/source-values").SourceValues | null;
  raw_extraction?: { account_decisions?: Record<string, { code: string; origin: string; reason: string }> };
  id: string;
  company_id: string;
  prefix: string | null;
  number: string | null;
  issue_date: string | null;
  provider_nit: string | null;
  provider_name: string | null;
  cufe: string | null;
  cost_center: string | null;
  subtotal: number;
  iva: number;
  retefuente: number;
  reteiva: number;
  reteica: number;
  total: number;
  status: string;
  siigo_status: string;
  siigo_id: string | null;
  siigo_number: string | null;
  siigo_error: string | null;
  siigo_error_kind?: string | null;
  siigo_attempts?: number | null;
  siigo_last_attempt_at?: string | null;
  siigo_reconciled_at?: string | null;
  siigo_trace?: unknown;
  voucher_number: string | null;
  posted_at: string | null;
  approved_at: string | null;
  processing_at: string | null;
  posting_error: string | null;
  file_path: string | null;
  file_name: string | null;
  /** Cuenta por pagar asignada automáticamente (NIT + histórico) o manualmente. */
  payable_account?: string | null;
  payable_source?: string | null;
  payable_manual?: boolean | null;
  /** Marcas de la sincronización contable entre borradores del mismo proveedor. */
  sync_source_label?: string | null;
  sync_applied_at?: string | null;
  sync_event_id?: string | null;
  /** Estado del recibo de pago (independiente de la causación). */
  paid_amount?: number | null;
  payment_status?: string | null;
  payment_enabled?: boolean | null;
  /** Forma de pago para Siigo. Es independiente de la cuenta por pagar. */
  payment_method?: string | null;
  payment_type_id?: string | null;
  payment_type_name?: string | null;
  payment_form_manual?: boolean | null;
  due_date?: string | null;

};

export type JournalRow = {
  invoice_id: string;
  account_code: string;
  account_name: string | null;
  debit: number;
  credit: number;
  cost_center: string | null;
};

export type Cuenta = { code: string; name: string | null };

export type DraftAccounts = {
  gasto: Cuenta | null;
  /** Todas las cuentas de gasto/costo del asiento, sin ocultar ninguna. */
  gastos: Cuenta[];
  iva: Cuenta | null;
  /** Todas las cuentas de IVA del asiento. */
  ivas: Cuenta[];
  payable: Cuenta | null;
  retenciones: Cuenta[];
  /** Retenciones separadas por tipo, tomadas del asiento real. */
  retefuente: Cuenta[];
  reteiva: Cuenta[];
  reteica: Cuenta[];
  otrasRetenciones: Cuenta[];
  /** Créditos del asiento sin cuenta (p. ej. una retención cuyo impuesto no se identificó). */
  creditoSinCuenta?: number;
  costCenter: string | null;
  debit: number;
  credit: number;
  /** Suma de los débitos de gasto/costo (sin IVA), para comparar contra el subtotal. */
  gastoDebit: number;
  lines: number;
};

const RET_PREFIX = ["2365", "2367", "2368"];
const esRetencion = (c: string) => RET_PREFIX.some((p) => c.startsWith(p));
const esIva = (c: string) => c.startsWith("24") && !esRetencion(c);
const esPasivo = (c: string) => (c.startsWith("22") || c.startsWith("23")) && !esRetencion(c);
/**
 * El IVA puede estar como descontable (24xx) o como mayor valor del gasto/costo
 * (por ejemplo 5115 o 7315). En ese caso la línea es independiente y su nombre
 * corresponde a la cuenta de IVA de la empresa.
 */
const esLineaIva = (code: string, name?: string | null) => esIva(code) || /\biva\b/i.test(String(name ?? ""));

/** Clasifica el comprobante ya almacenado en cuentas de gasto/costo, IVA y por pagar. */
export function classifyJournal(rows: JournalRow[]): DraftAccounts {
  const out: DraftAccounts = {
    gasto: null, gastos: [], iva: null, ivas: [], payable: null, retenciones: [],
    retefuente: [], reteiva: [], reteica: [], otrasRetenciones: [],
    costCenter: null, debit: 0, credit: 0, gastoDebit: 0, lines: rows.length,
  };
  let mayorGasto = -1;
  let mayorPasivo = -1;
  let mayorIva = -1;
  const push = (list: Cuenta[], c: Cuenta) => { if (!list.some((x) => x.code === c.code)) list.push(c); };
  for (const r of rows) {
    const code = String(r.account_code ?? "").trim();
    const debit = Number(r.debit || 0);
    const credit = Number(r.credit || 0);
    out.debit += debit;
    out.credit += credit;
    if (credit > 0 && !code) out.creditoSinCuenta = (out.creditoSinCuenta ?? 0) + credit;
    if (!out.costCenter && r.cost_center) out.costCenter = r.cost_center;
    // Document adjustments remain in journal totals, but are not purchase expenses.
    // Do not exempt arbitrary class-4 debits or adjustments over the one-peso limit.
    if (code === "42958101" && /ajuste (al peso|por redondeo del documento)/i.test(r.account_name ?? "") &&
      ((debit > 0 && credit === 0 && toCents(debit) <= 100) || (credit > 0 && debit === 0 && toCents(credit) <= 100))) continue;
    if (esRetencion(code)) {
      const c = { code, name: r.account_name };
      push(out.retenciones, c);
      if (code.startsWith("2365")) push(out.retefuente, c);
      else if (code.startsWith("2367")) push(out.reteiva, c);
      else if (code.startsWith("2368")) push(out.reteica, c);
      else push(out.otrasRetenciones, c);
      continue;
    }
    if (debit > 0 && esLineaIva(code, r.account_name)) {
      push(out.ivas, { code, name: r.account_name });
      if (debit > mayorIva) { mayorIva = debit; out.iva = { code, name: r.account_name }; }
      continue;
    }
    if (credit > 0 && esPasivo(code)) {
      if (credit > mayorPasivo) { mayorPasivo = credit; out.payable = { code, name: r.account_name }; }
      continue;
    }
    if (debit > 0) {
      push(out.gastos, { code, name: r.account_name });
      out.gastoDebit += debit;
      if (debit > mayorGasto) { mayorGasto = debit; out.gasto = { code, name: r.account_name }; }
    }
  }
  return out;
}

export type Alerta = { level: "ok" | "warn" | "error"; message: string };

/** Alertas visuales; no modifican la causación, solo indican qué revisar con el lápiz. */
export function alertasBorrador(inv: DraftInvoice, acc: DraftAccounts | undefined, pucCodes: Set<string>, inventario = false): Alerta[] {
  const a: Alerta[] = [];
  const source = inv.source_override ?? sourceFromRaw(inv.raw_extraction);
  if (source) for (const message of [...sourceErrors(source), ...compareSource(source, inv)]) a.push({ level: "error", message });
  if (!acc || acc.lines === 0) { a.push({ level: "error", message: "Sin comprobante contable generado." }); return a; }
  if (!inv.provider_nit) a.push({ level: "error", message: "Proveedor sin NIT." });
  if (!inv.number) a.push({ level: "error", message: "Sin número de factura." });
  if (!inv.issue_date) a.push({ level: "error", message: "Sin fecha de factura." });
  if (Number(inv.total || 0) <= 0) a.push({ level: "error", message: "Valor total inválido." });
  if (!acc.gasto || !acc.gasto.code) a.push({ level: "error", message: "Pendiente de cuenta de gasto/costo: asígnala en la revisión (lápiz)." });
  else if (pucCodes.size && !pucCodes.has(acc.gasto.code)) a.push({ level: "error", message: `Cuenta ${acc.gasto.code} no existe en el PUC.` });
  for (const g of acc.gastos) {
    if (!isValidPurchaseAccount(g.code, inventario)) a.push({ level: "error", message: `Pendiente de cuenta: ${g.code || "sin cuenta"} no es gasto válido (5, 6, 7, 15, 16, 17${inventario ? " o inventario 14" : ""}).` });
    else if (g.code && pucCodes.size && !pucCodes.has(g.code)) a.push({ level: "error", message: `Cuenta ${g.code} no existe en el PUC.` });
  }
  if (Number(inv.iva || 0) > 0) {
    if (!acc.iva || !acc.iva.code) a.push({ level: "error", message: "IVA sin impuesto elegido: selecciona el IVA de cada renglón en la revisión (lápiz)." });
    else if (pucCodes.size && !pucCodes.has(acc.iva.code)) a.push({ level: "error", message: `Cuenta de IVA ${acc.iva.code} no existe en el PUC.` });
  }
  // La cuenta por pagar puede venir del comprobante o de la asignación automática
  // guardada en la factura (NIT → histórico). Cualquiera de las dos es válida.
  const payableCode = (acc.payable?.code ?? inv.payable_account ?? "").trim();
  if (!payableCode) a.push({ level: "error", message: "Proveedor sin cuenta por pagar." });
  else if (pucCodes.size && !pucCodes.has(payableCode)) a.push({ level: "error", message: `Cuenta por pagar ${payableCode} no existe en el PUC.` });
  else if (!isPayableCode(payableCode)) a.push({ level: "error", message: `La cuenta ${payableCode} no es una cuenta por pagar válida (grupos 22 o 23).` });
  if ((acc.creditoSinCuenta ?? 0) > 0)
    a.push({ level: "error", message: `Retención sin impuesto: la factura retuvo ${Math.round(acc.creditoSinCuenta ?? 0).toLocaleString("es-CO")} y no se identificó el impuesto; selecciónalo en la revisión (lápiz).` });
  if (Math.abs(acc.debit - acc.credit) >= EPS_COP) {
    // Pista: a qué valor del documento corresponde la diferencia.
    const dif = Math.round((acc.debit - acc.credit) * 100) / 100;
    const abs = Math.abs(dif);
    const cerca = (v: unknown) => Number(v || 0) > 0 && Math.abs(abs - Number(v)) <= 1;
    const pista = cerca(inv.iva) ? " Coincide con el IVA del documento: revisa el tratamiento del IVA."
      : cerca((inv as { discount?: unknown }).discount) ? " Coincide con el descuento global del documento."
      : cerca((inv as { impoconsumo?: unknown }).impoconsumo) ? " Coincide con el INC del documento."
      : cerca(inv.retefuente) || cerca(inv.reteiva) || cerca(inv.reteica) ? " Coincide con una retención del documento."
      : "";
    a.push({ level: "error", message: `El asiento no está cuadrado: ${dif > 0 ? "sobran débitos" : "faltan débitos"} por ${abs.toLocaleString("es-CO")}.${pista}` });
  }
  // Bloqueante: la suma de las líneas de gasto/costo debe igualar el subtotal del documento.
  const subtotal = Number(inv.subtotal || 0);
  if (!source && subtotal > 0 && acc.gastoDebit > 0 && Math.abs(acc.gastoDebit - subtotal) >= EPS_COP)
    a.push({ level: "error", message: "La suma de las líneas no coincide con el subtotal del documento." });
  // Informativas: no bloquean la aprobación, solo piden confirmación visual.
  if (inv.issue_date) {
    const inicioMes = new Date();
    inicioMes.setDate(1);
    inicioMes.setHours(0, 0, 0, 0);
    if (new Date(`${inv.issue_date}T00:00:00`) < inicioMes)
      a.push({ level: "warn", message: "Posible gasto de periodo anterior: la fecha de la factura es de un mes pasado." });
  }
  if (acc.gastos.some((g) => g.code.startsWith("1330")))
    a.push({ level: "warn", message: "Confirmar cruce de anticipo: el asiento usa una cuenta de anticipos (1330)." });
  if (inv.processing_at) a.push({ level: "warn", message: "La factura está siendo procesada." });
  if (inv.posting_error) a.push({ level: "warn", message: inv.posting_error });
  if (a.length === 0) a.push({ level: "ok", message: "Recomendación completa." });
  return a;
}

export type ResultadoFactura = { id: string; etiqueta: string; ok: boolean; message: string };

/** Valida y aprueba una factura. Nunca bloquea a las demás del lote. */
export async function aprobarBorrador(
  inv: DraftInvoice,
  acc: DraftAccounts | undefined,
  pucCodes: Set<string>,
  etiqueta: string,
  userId: string | null,
  inventario = false,
): Promise<ResultadoFactura> {
  const fallas = alertasBorrador(inv, acc, pucCodes, inventario).filter((x) => x.level === "error");
  if (inv.status !== "borrador" && inv.status !== "error")
    return { id: inv.id, etiqueta, ok: false, message: "La factura ya no está en borrador." };
  if (inv.processing_at) return { id: inv.id, etiqueta, ok: false, message: "La factura está siendo procesada." };
  if (fallas[0]) return { id: inv.id, etiqueta, ok: false, message: fallas[0].message };

  const dup = await findExistingInvoice(
    inv.company_id,
    { cufe: inv.cufe, provider_nit: inv.provider_nit, prefix: inv.prefix, number: inv.number },
    inv.id,
  );
  if (
    dup &&
    (dup.status === "aprobado" ||
      dup.status === "causada" ||
      dup.status === "historico" ||
      dup.status === "sincronizada" ||
      dup.siigo_status === "sincronizada")
  )
    return { id: inv.id, etiqueta, ok: false, message: "Posible factura duplicada: ya existe una causación para el mismo proveedor y número." };

  const { data, error } = await supabase
    .from("invoices")
    .update({
      status: "aprobado",
      siigo_status: "pendiente",
      siigo_error: null,
      posting_error: null,
      approved_at: new Date().toISOString(),
      approved_by: userId,
    } as never)
    .eq("id", inv.id)
    .in("status", ["borrador", "error"])
    .neq("siigo_status", "sincronizada")
    .select("id");
  if (error) return { id: inv.id, etiqueta, ok: false, message: error.message };
  if (!data?.length) return { id: inv.id, etiqueta, ok: false, message: "La factura cambió de estado durante el proceso." };
  // Aprendizaje: la cuenta por pagar aprobada queda asociada al NIT del proveedor en esta empresa.
  const cuentaPagar = acc?.payable?.code ?? inv.payable_account ?? null;
  await learnPayableAccount(inv.company_id, inv.provider_nit, cuentaPagar);
  return { id: inv.id, etiqueta, ok: true, message: "Aprobada." };
}

type PostResult = { ok: boolean; already?: boolean; voucher_number?: string | null; message?: string; code?: string };

/**
 * Causa UNA factura generando su propio comprobante y consecutivo.
 * La función de base de datos valida duplicados y es idempotente.
 */
export async function causarFactura(inv: DraftInvoice, etiqueta: string): Promise<ResultadoFactura> {
  // Aprobada pero con un comprobante de una causación anterior (se editó y se volvió a aprobar sin revertir): el
  // comprobante viejo ya no corresponde a lo aprobado. Se revierte esa causación y se genera uno nuevo; si no, la
  // factura quedaba para siempre «Aprobada» con comprobante y sin poder pasar a Causada ni enviarse a Siigo.
  if (inv.voucher_number && estadoUnico(inv) === "aprobado") {
    const rev = await llamarRpc("revert_invoice_posting", inv.id);
    if (!rev.ok)
      return { id: inv.id, etiqueta, ok: false, message: `No se pudo regenerar el comprobante anterior (${inv.voucher_number}): ${rev.message ?? "error"}` };
  } else if (inv.voucher_number)
    return { id: inv.id, etiqueta, ok: true, message: `Factura ya causada. Comprobante ${inv.voucher_number}.` };
  // Flujo obligatorio: solo se causa lo que ya fue aprobado.
  if (estadoUnico(inv) !== "aprobado")
    return { id: inv.id, etiqueta, ok: false, message: "Solo se pueden causar facturas en estado Aprobada." };
  if (inv.processing_at) return { id: inv.id, etiqueta, ok: false, message: "La factura está siendo procesada." };
  const rpc = ((...args: unknown[]) => (supabase.rpc as unknown as (...x: unknown[]) => unknown)(...args)) as unknown as (
    fn: string,
    args: Record<string, unknown>,
  ) => PromiseLike<{ data: PostResult | null; error: { message: string } | null }>;
  const { data, error } = await rpc("post_invoice", { _invoice_id: inv.id });
  if (error) return { id: inv.id, etiqueta, ok: false, message: error.message };
  const res = data ?? { ok: false, message: "Sin respuesta del servidor." };
  if (!res.ok) return { id: inv.id, etiqueta, ok: false, message: res.message ?? "No fue posible causar la factura." };
  return {
    id: inv.id,
    etiqueta,
    ok: true,
    message: res.already ? `Factura ya causada. Comprobante ${res.voucher_number}.` : `Comprobante ${res.voucher_number}.`,
  };
}

type RpcResult = { ok: boolean; message?: string };

async function llamarRpc(fn: string, invoiceId: string): Promise<RpcResult> {
  const rpc = ((...args: unknown[]) => (supabase.rpc as unknown as (...x: unknown[]) => unknown)(...args)) as unknown as (
    name: string,
    args: Record<string, unknown>,
  ) => PromiseLike<{ data: RpcResult | null; error: { message: string } | null }>;
  const { data, error } = await rpc(fn, { _invoice_id: invoiceId });
  if (error) return { ok: false, message: error.message };
  return data ?? { ok: false, message: "Sin respuesta del servidor." };
}

/** Devuelve una factura aprobada (aún sin causar) al estado borrador para poder editarla. */
export async function devolverABorrador(inv: DraftInvoice, etiqueta: string): Promise<ResultadoFactura> {
  const res = await llamarRpc("return_invoice_to_draft", inv.id);
  return { id: inv.id, etiqueta, ok: res.ok, message: res.message ?? (res.ok ? "Devuelta a borrador." : "No fue posible devolverla a borrador.") };
}

/** Revierte la causación local (comprobante interno) siempre que no se haya sincronizado. */
export async function revertirCausacion(inv: DraftInvoice, etiqueta: string): Promise<ResultadoFactura> {
  const res = await llamarRpc("revert_invoice_posting", inv.id);
  return { id: inv.id, etiqueta, ok: res.ok, message: res.message ?? (res.ok ? "Causación revertida." : "No fue posible revertir la causación.") };
}

export type EtapaMasiva = "aprobar" | "causar" | "siigo" | "devolver" | "revertir";

/** Etapas permitidas para cada estado: cada acción actúa solo sobre su etapa del flujo. */
export function accionDisponible(estado: EstadoFactura, etapa: EtapaMasiva): boolean {
  switch (etapa) {
    case "aprobar":
      return estado === "borrador" || estado === "error";
    case "causar":
      return estado === "aprobado";
    case "siigo":
      return estado === "causada" || estado === "error_siigo";
    case "devolver":
      return estado === "aprobado";
    case "revertir":
      return estado === "causada" || estado === "error_siigo";
  }
}

export const ETAPA_LABEL: Record<EtapaMasiva, string> = {
  aprobar: "Aprobar",
  causar: "Causar",
  siigo: "Causar en Siigo",
  devolver: "Devolver a borrador",
  revertir: "Revertir causación",
};
