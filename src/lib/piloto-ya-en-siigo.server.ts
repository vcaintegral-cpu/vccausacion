// Piloto automático — marca como «ya en Siigo» los borradores cuya compra la contadora registró directamente en
// Siigo, para que el piloto no pregunte por correo su cuenta o retención, no los evalúe ni intente enviarlos.
// Reglas de seguridad: solo toca borradores (o con error) SIN documento en Siigo y SIN comprobante interno; el cruce es
// por tercero + número de la factura del proveedor (o CUFE); nunca borra nada.
import type { SupabaseClient } from "@supabase/supabase-js";

import { emparejarYaEnSiigo, type BorradorCandidato } from "./piloto-ya-en-siigo";

type Db = SupabaseClient;

export type ResultadoYaEnSiigo = {
  /** Borradores del mes sin documento en Siigo que se revisaron. */
  revisados: number;
  /** Los que ya estaban registrados en Siigo y quedaron como sincronizados. */
  marcados: number;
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
    preguntasCerradas: 0,
    incompleta: false,
    etiquetas: [],
  };
  const { data } = await db
    .from("invoices")
    .select("id, prefix, number, provider_nit, cufe, status")
    .eq("company_id", companyId)
    .eq("doc_kind", "compra")
    .in("status", ["borrador", "error"])
    .gte("issue_date", mes.desde)
    .lte("issue_date", mes.hasta)
    .is("siigo_id", null)
    .is("siigo_number", null)
    .is("voucher_number", null)
    .limit(1000);
  const borradores = (data ?? []) as Array<BorradorCandidato & { status: string }>;
  res.revisados = borradores.length;
  if (!borradores.length) return res;

  // Compras que Siigo ya tiene (por fecha de creación, desde el inicio del mes de trabajo).
  const { siigoUseCompany } = await import("./siigo.server");
  const { leerPaginasSiigoCore } = await import("./conciliacion-dian.functions");
  await siigoUseCompany(companyId);
  const compras: Awaited<ReturnType<typeof leerPaginasSiigoCore>>["registros"] = [];
  let pagina: number | null = 1;
  for (let vuelta = 0; pagina && vuelta < 6; vuelta += 1) {
    const r = await leerPaginasSiigoCore("purchases", mes.desde, pagina);
    compras.push(...r.registros);
    pagina = r.siguientePagina;
  }
  res.incompleta = pagina !== null;

  const hallados = emparejarYaEnSiigo(borradores, compras);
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
      .eq("id", h.borrador.id)
      .eq("company_id", companyId)
      .in("status", ["borrador", "error"])
      .is("siigo_id", null)
      .is("voucher_number", null)
      .select("id");
    if (!actualizadas?.length) continue;
    res.marcados += 1;
    res.etiquetas.push(
      `${[h.borrador.prefix, h.borrador.number].filter(Boolean).join("-") || "Sin número"} → ${h.siigo.name ?? h.siigo.id ?? "Siigo"}`,
    );
    marcadosNit.add(nitLimpio(h.borrador.provider_nit));
    await db.from("invoice_events").insert({
      company_id: companyId,
      invoice_id: h.borrador.id,
      status: "historico",
      siigo_status: "sincronizada",
      action: "Sincronizada – ya registrada en Siigo",
      message: `${h.siigo.name ?? h.siigo.id ?? "Siigo"}: ${nota} Cruce por ${h.por === "cufe" ? "CUFE" : "tercero y número de factura"}.`,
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
