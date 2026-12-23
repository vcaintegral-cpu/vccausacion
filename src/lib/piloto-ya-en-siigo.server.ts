// Piloto automático — marca como «ya en Siigo» los borradores cuya compra la contadora registró directamente en
// Siigo, para que el piloto no pregunte por correo su cuenta o retención, no los evalúe ni intente enviarlos.
// Reglas de seguridad: solo toca borradores (o con error) SIN documento en Siigo y SIN comprobante interno; el cruce es
// por tercero + número de la factura del proveedor (o CUFE); nunca borra nada.
import type { SupabaseClient } from "@supabase/supabase-js";

import { notaCreditoGuardada } from "./nota-credito";
import {
  emparejarNotasYaEnSiigo,
  emparejarYaEnSiigo,
  type BorradorCandidato,
  type NotaCandidata,
} from "./piloto-ya-en-siigo";

type Db = SupabaseClient;

export type ResultadoYaEnSiigo = {
  /** Borradores del mes sin documento en Siigo que se revisaron. */
  revisados: number;
  /** Los que ya estaban registrados en Siigo y quedaron como sincronizados (facturas y notas crédito). */
  marcados: number;
  /** De los marcados, cuántos son notas crédito (registradas en Siigo como nota débito). */
  notasMarcadas: number;
  /** Preguntas por correo (cuenta del proveedor) cerradas porque ya no quedan borradores de ese proveedor. */
  preguntasCerradas: number;
  /** La lectura de Siigo quedó incompleta (límite de tiempo): puede faltar alguna en la próxima pasada. */
  incompleta: boolean;
  /** Etiquetas de las marcadas (para el reporte). */
  etiquetas: string[];
};

const nitLimpio = (n: string | null | undefined) =>
  String(n ?? "")
    .replace(/\D/g, "")
    .replace(/^0+/, "");

export async function marcarYaEnSiigo(
  db: Db,
  companyId: string,
  mes: { desde: string; hasta: string },
): Promise<ResultadoYaEnSiigo> {
  const res: ResultadoYaEnSiigo = {
    revisados: 0,
    marcados: 0,
    notasMarcadas: 0,
    preguntasCerradas: 0,
    incompleta: false,
    etiquetas: [],
  };
  const { data } = await db
    .from("invoices")
    .select("id, prefix, number, provider_nit, cufe, status, issue_date, total, file_name, raw_extraction")
    .eq("company_id", companyId)
    .eq("doc_kind", "compra")
    .in("status", ["borrador", "error"])
    .gte("issue_date", mes.desde)
    .lte("issue_date", mes.hasta)
    .is("siigo_id", null)
    .is("siigo_number", null)
    .is("voucher_number", null)
    .limit(1000);
  type Fila = BorradorCandidato & {
    status: string;
    issue_date: string | null;
    total: number | string | null;
    file_name: string | null;
    raw_extraction: unknown;
  };
  const todos = (data ?? []) as Fila[];
  // Las notas crédito de compra no se causan desde la herramienta: se registran en Siigo como nota débito.
  const esNota = (f: Fila) =>
    notaCreditoGuardada({
      raw_extraction: f.raw_extraction,
      total: f.total == null ? null : Number(f.total),
      file_name: f.file_name,
    });
  const borradores = todos.filter((f) => !esNota(f));
  const notas: NotaCandidata[] = todos.filter(esNota).map((f) => ({
    id: f.id,
    prefix: f.prefix,
    number: f.number,
    provider_nit: f.provider_nit,
    issue_date: f.issue_date,
    total: f.total == null ? null : Number(f.total),
  }));
  res.revisados = todos.length;
  if (!todos.length) return res;

  // Compras que Siigo ya tiene (por fecha de creación, desde el inicio del mes de trabajo).
  const { siigoUseCompany } = await import("./siigo.server");
  const { leerPaginasSiigoCore } = await import("./conciliacion-dian.functions");
  await siigoUseCompany(companyId);
  type Registros = Awaited<ReturnType<typeof leerPaginasSiigoCore>>["registros"];
  const leer = async (endpoint: "purchases" | "debit-notes"): Promise<Registros> => {
    const salida: Registros = [];
    let pagina: number | null = 1;
    for (let vuelta = 0; pagina && vuelta < 6; vuelta += 1) {
      const r = await leerPaginasSiigoCore(endpoint, mes.desde, pagina);
      if (r.noDisponible) return salida;
      salida.push(...r.registros);
      pagina = r.siguientePagina;
    }
    if (pagina !== null) res.incompleta = true;
    return salida;
  };
  const compras = borradores.length ? await leer("purchases") : [];
  const debitos = notas.length ? await leer("debit-notes") : [];

  const hallados = emparejarYaEnSiigo(borradores, compras).map((h) => ({
    id: h.borrador.id,
    prefix: h.borrador.prefix,
    number: h.borrador.number,
    provider_nit: h.borrador.provider_nit,
    siigo: h.siigo,
    nota: false,
    detalle: `Cruce por ${h.por === "cufe" ? "CUFE" : "tercero y número de factura"}.`,
  }));
  for (const n of emparejarNotasYaEnSiigo(notas, debitos))
    hallados.push({
      id: n.nota.id,
      prefix: n.nota.prefix,
      number: n.nota.number,
      provider_nit: n.nota.provider_nit,
      siigo: n.siigo,
      nota: true,
      detalle: "Nota crédito registrada en Siigo como nota débito (cruce por tercero, valor y fecha).",
    });
  if (!hallados.length) return res;

  const ahora = new Date().toISOString();
  const nota = "Ya estaba registrada directamente en Siigo (detectada por el piloto automático).";
  const marcadosNit = new Set<string>();
  for (const h of hallados) {
    const { data: actualizadas } = await db
      .from("invoices")
      .update({
        siigo_status: "sincronizada",
        status: "historico",
        siigo_id: h.siigo.id,
        siigo_number: h.siigo.name,
        siigo_error: null,
        siigo_error_kind: null,
        siigo_synced_at: ahora,
        siigo_reconciled_note: nota,
        siigo_reconciled_at: ahora,
      })
      .eq("id", h.id)
      .eq("company_id", companyId)
      .in("status", ["borrador", "error"])
      .is("siigo_id", null)
      .is("voucher_number", null)
      .select("id");
    if (!actualizadas?.length) continue;
    res.marcados += 1;
    if (h.nota) res.notasMarcadas += 1;
    res.etiquetas.push(
      `${h.nota ? "NC " : ""}${[h.prefix, h.number].filter(Boolean).join("-") || "Sin número"} → ${h.siigo.name ?? h.siigo.id ?? "Siigo"}`,
    );
    marcadosNit.add(nitLimpio(h.provider_nit));
    await db.from("invoice_events").insert({
      company_id: companyId,
      invoice_id: h.id,
      status: "historico",
      siigo_status: "sincronizada",
      action: "Sincronizada – ya registrada en Siigo",
      message: `${h.siigo.name ?? h.siigo.id ?? "Siigo"}: ${nota} ${h.detalle}`,
      created_by: null,
    });
  }

  // Preguntas por correo («¿qué cuenta uso con este proveedor?») que ya no tienen borradores por los que preguntar.
  if (marcadosNit.size) {
    const { data: restantes } = await db
      .from("invoices")
      .select("provider_nit")
      .eq("company_id", companyId)
      .eq("doc_kind", "compra")
      .eq("status", "borrador")
      .gte("issue_date", mes.desde)
      .lte("issue_date", mes.hasta)
      .is("siigo_id", null)
      .limit(1000);
    const conBorrador = new Set(
      ((restantes ?? []) as Array<{ provider_nit: string | null }>).map((r) => nitLimpio(r.provider_nit)),
    );
    const periodo = mes.desde.slice(0, 7);
    for (const nit of marcadosNit) {
      if (!nit || conBorrador.has(nit)) continue;
      const { data: cerradas } = await db
        .from("piloto_decisiones")
        .update({ estado: "descartada" })
        .eq("company_id", companyId)
        .eq("clave", `cuenta|${nit}|${periodo}`)
        .eq("estado", "pendiente")
        .select("id");
      res.preguntasCerradas += cerradas?.length ?? 0;
    }
  }
  return res;
}
