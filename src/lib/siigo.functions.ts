import { productoDelCatalogo } from "./siigo-products-match";
import { effectiveSource, validateStoredJournal } from "@/lib/source-values";
import {
  adaptPurchaseItems,
  ajusteAlPesoSiigo,
  cuentaAjustePesoCompra,
  ajustarPrecisionRenglones,
  ivaSiigoCentavos,
  elegirIvaSiigoPorNombre,
  capitalizedIvaRow,
  motivoSinAjuste,
  retentionRowsExcluding,
  purchaseLineErrors,
  purchaseReadbackComparison,
  purchaseReadbackErrors,
  purchasePayloadErrors,
  resolvePurchaseInc,
} from "@/lib/siigo-purchase-validation";
import { toCents } from "@/lib/money";
import { esCeroCOP, roundCOP } from "@/lib/money";
import { funcionActiva } from "@/empresas/registro";
import {
  cuentaParaImpuesto,
  prefijosDeImpuesto,
  usoHistoricoDeImpuestos,
} from "@/lib/cuentas-impuestos";
import { nombreProductoSiigo } from "@/lib/producto-coincidencia";
import {
  estadoFacturaAfectada,
  facturaReferidaEnTexto,
  mensajeNotaCredito,
  notaCreditoGuardada,
} from "@/lib/nota-credito";
import { createServerFn } from "@tanstack/react-start";
import { resolveOperationalAccount, validarCuenta } from "@/lib/puc-hierarchy";
import { mensajeSiigoAmigable } from "@/lib/siigo-errors";
import {
  conciliableInformadoPorSiigo,
  ajusteRedondeoSiigo,
  calculateNetPayable,
  validarCuadreNeto,
  mensajeDiferenciaPagos,
  retencionCalculadaPorSiigo,
  validarFormaPago,
  vencimientoDeFactura,
  type ValidacionPago,
} from "@/lib/siigo-payment";
import { checkInvoiceCompany, motivoBloqueoEmpresa } from "./company-validation";
import { requireSupabaseAuth } from "@/integrations/supabase/auth-middleware";
import { normalizeItemType } from "@/lib/item-type";
import { isPayableCode } from "@/lib/accounting";
import type { SupabaseClient } from "@supabase/supabase-js";
import type { Database, Json } from "@/integrations/supabase/types";

export type SiigoStatus = {
  configured: boolean;
  connected: boolean;
  user: string | null;
  partnerId: string | null;
  missing: string[];
  warnings: string[];
  error: string | null;
  checkedAt: string;
};

export const siigoStatus = createServerFn({ method: "POST" })
  .middleware([requireSupabaseAuth])
  .inputValidator((input: { companyId: string }) => {
    if (!input?.companyId) throw new Error("companyId requerido");
    return input;
  })
  .handler(async ({ data }): Promise<SiigoStatus> => {
    const { siigoConfig, siigoGet, siigoUseCompany } = await import("./siigo.server");
    await siigoUseCompany(data.companyId, true);
    const cfg = siigoConfig();
    const checkedAt = new Date().toISOString();
    if (cfg.missing.length > 0) {
      return {
        configured: false,
        connected: false,
        user: cfg.username || null,
        partnerId: cfg.partnerId || null,
        missing: cfg.missing,
        warnings: cfg.warnings,
        error: `Esta empresa aún no tiene conexión con Siigo (${cfg.missing.join(", ")}).`,
        checkedAt,
      };
    }
    try {
      await siigoGet("/v1/users");
      return {
        configured: true,
        connected: true,
        user: cfg.username,
        partnerId: cfg.partnerId,
        missing: [],
        warnings: cfg.warnings,
        error: null,
        checkedAt,
      };
    } catch (e) {
      const message = e instanceof Error ? e.message : JSON.stringify(e);
      console.error("[siigo] verificación de conexión fallida:", message);
      return {
        configured: true,
        connected: false,
        user: cfg.username,
        partnerId: cfg.partnerId,
        missing: [],
        warnings: cfg.warnings,
        error: message,
        checkedAt,
      };
    }
  });

export const siigoImportProviders = createServerFn({ method: "POST" })
  .middleware([requireSupabaseAuth])
  .inputValidator((input: { companyId: string }) => {
    if (!input?.companyId) throw new Error("companyId requerido");
    return input;
  })
  .handler(async ({ data, context }) => {
    const { siigoGet, siigoUseCompany } = await import("./siigo.server");
    await siigoUseCompany(data.companyId);
    type Customer = {
      identification?: string;
      name?: string[] | string;
      commercial_name?: string;
      address?: { address?: string; city?: { city_name?: string } };
      phones?: { number?: string }[];
      contacts?: { email?: string }[];
    };
    const res = await siigoGet<{ results?: Customer[] }>("/v1/customers?page_size=100");
    const rows = (res.results ?? [])
      .map((c) => ({
        company_id: data.companyId,
        nit: String(c.identification ?? "").trim(),
        name:
          (Array.isArray(c.name) ? c.name.join(" ") : c.name) || c.commercial_name || "Sin nombre",
        address: c.address?.address ?? null,
        city: c.address?.city?.city_name ?? null,
        phone: c.phones?.[0]?.number ?? null,
        email: c.contacts?.[0]?.email ?? null,
      }))
      .filter((r) => r.nit);

    if (rows.length === 0) return { imported: 0 };

    const { error } = await context.supabase
      .from("providers")
      .upsert(rows, { onConflict: "company_id,nit", ignoreDuplicates: false });
    if (error) throw new Error(error.message);
    return { imported: rows.length };
  });

export const siigoImportPuc = createServerFn({ method: "POST" })
  .middleware([requireSupabaseAuth])
  .inputValidator((input: { companyId: string }) => {
    if (!input?.companyId) throw new Error("companyId requerido");
    return input;
  })
  .handler(async ({ data, context }) => {
    pucPorEmpresa.clear();
    const { siigoGet, siigoUseCompany } = await import("./siigo.server");
    await siigoUseCompany(data.companyId);
    // Verificado contra la API real de Siigo (agosto 2026):
    //   /v1/accounts, /v1/chart-of-accounts, /v1/accounting-accounts... -> 404
    //   /v1/account-groups -> grupos de inventario (id/name/active), NO son cuentas del PUC
    // La API pública de Siigo no expone el catálogo del PUC. Las cuentas contables
    // sí aparecen dentro de los comprobantes contables: /v1/journals -> results[].items[].account
    //   { "code": "51350502", "movement": "Debit" }
    // Por eso el PUC se reconstruye a partir de las cuentas realmente usadas.
    type JournalItem = {
      account?: { code?: string | number; movement?: string; name?: string };
      description?: string;
    };
    type Journal = { items?: JournalItem[] };
    type JournalPage = {
      pagination?: { page?: number; page_size?: number; total_results?: number };
      results?: Journal[];
    };

    const pageSize = 100;
    const found = new Map<string, { name: string; nature: string }>();
    let scanned = 0;

    for (let page = 1; ; page++) {
      const path = `/v1/journals?page=${page}&page_size=${pageSize}`;
      console.log(
        "[siigo][puc] consultando",
        `https://api.siigo.com${path}`,
        "companyId:",
        data.companyId,
      );
      let res: JournalPage;
      try {
        // siigoGet ya registra URL, código HTTP y cuerpo de la respuesta.
        res = await siigoGet<JournalPage>(path);
      } catch (e) {
        console.error(
          "[siigo][puc] error consultando",
          path,
          e instanceof Error ? e.message : JSON.stringify(e),
        );
        if (page === 1) throw e;
        break;
      }
      const results = res.results ?? [];
      if (page === 1) {
        console.log(
          "[siigo][puc] estructura de la respuesta:",
          JSON.stringify({ pagination: res.pagination, primerRegistro: results[0] ?? null }).slice(
            0,
            2000,
          ),
        );
      }
      scanned += results.length;
      for (const j of results) {
        for (const it of j.items ?? []) {
          const code = String(it.account?.code ?? "").trim();
          if (!code) continue;
          const nature = (it.account?.movement ?? "").toLowerCase().startsWith("cr")
            ? "credito"
            : "debito";
          const name =
            (it.account?.name ?? it.description ?? `Cuenta ${code}`).trim() || `Cuenta ${code}`;
          if (!found.has(code)) found.set(code, { name, nature });
        }
      }
      const total = res.pagination?.total_results;
      console.log(
        "[siigo][puc] página",
        page,
        "comprobantes:",
        results.length,
        "| cuentas únicas acumuladas:",
        found.size,
      );
      if (results.length < pageSize || (typeof total === "number" && total > 0 && scanned >= total))
        break;
    }

    console.log(
      "[siigo][puc] comprobantes revisados:",
      scanned,
      "| cuentas únicas encontradas:",
      found.size,
    );

    type ExistingPucRow = Database["public"]["Tables"]["puc_accounts"]["Row"];
    const existing = new Map<string, ExistingPucRow>();
    for (let from = 0; ; from += 1000) {
      const { data: page, error: existingError } = await context.supabase
        .from("puc_accounts")
        .select(
          "id,company_id,code,name,nature,active,source,level,parent_code,has_children,is_movement,excel_active,siigo_id,siigo_code,synced_at,siigo_active,siigo_is_movement,siigo_seen_at,created_at,requires_cost_center",
        )
        .eq("company_id", data.companyId)
        .order("code")
        .range(from, from + 999);
      if (existingError)
        throw new Error(`No fue posible preservar el PUC actual: ${existingError.message}`);
      for (const account of page ?? []) existing.set(account.code, account);
      if ((page ?? []).length < 1000) break;
    }
    const now = new Date().toISOString();
    const rows = [...found.entries()].map(([code, v]) => {
      const current = existing.get(code);
      return {
        ...current,
        company_id: data.companyId,
        code,
        name: current?.name ?? v.name,
        nature: current?.nature ?? v.nature,
        source: current?.source ?? "siigo",
        active: current?.active ?? true,
        is_movement: current?.is_movement ?? true,
        siigo_code: code,
        synced_at: now,
        siigo_active: true,
        siigo_is_movement: true,
        siigo_seen_at: now,
      };
    });
    console.log("[siigo][puc] registros válidos para insertar:", rows.length);
    if (rows.length === 0) {
      console.warn(
        "[siigo][puc] no se encontraron cuentas en los comprobantes de Siigo; no se inserta nada.",
      );
      return { imported: 0 };
    }

    // Las cuentas que ya existen llevan su id; las nuevas de Siigo no. Si se envían
    // mezcladas en un mismo upsert, PostgREST manda id = NULL para las nuevas (en vez de
    // generarlo) y la base las rechaza: "null value in column id … violates not-null
    // constraint". Por eso se envían en grupos separados, de a 500.
    const conId = rows.filter((r) => (r as { id?: string }).id);
    const nuevas = rows
      .filter((r) => !(r as { id?: string }).id)
      .map((r) => {
        const { id: _sinId, ...resto } = r as typeof r & { id?: string };
        return resto;
      });
    let inserted: Array<{ id: string }> = [];
    let error: {
      code?: string;
      message: string;
      details?: string | null;
      hint?: string | null;
    } | null = null;
    for (const grupo of [conId, nuevas]) {
      for (let i = 0; i < grupo.length && !error; i += 500) {
        const res = await context.supabase
          .from("puc_accounts")
          .upsert(grupo.slice(i, i + 500) as never, {
            onConflict: "company_id,code",
            ignoreDuplicates: false,
          })
          .select("id");
        if (res.error) error = res.error;
        else inserted = inserted.concat((res.data ?? []) as Array<{ id: string }>);
      }
    }
    if (error) {
      console.error("[siigo][puc] error de Supabase al insertar:", JSON.stringify(error));
      throw new Error(
        `Supabase puc_accounts [${error.code ?? "sin código"}]: ${error.message}` +
          (error.details ? ` | detalles: ${error.details}` : "") +
          (error.hint ? ` | hint: ${error.hint}` : ""),
      );
    }
    const insertedCount = inserted?.length ?? 0;
    console.log(
      "[siigo][puc] filas insertadas en puc_accounts:",
      insertedCount,
      "(enviadas:",
      rows.length,
      ", duplicadas ignoradas:",
      rows.length - insertedCount,
      ")",
    );
    const { rebuildPucHierarchy } = await import("./puc-sync.server");
    const jerarquia = await rebuildPucHierarchy(context.supabase, data.companyId);
    return { imported: insertedCount, total: jerarquia.total, movimiento: jerarquia.movimiento };
  });

/** Recalcula la jerarquía del PUC (nivel, padre, hijas, cuentas de movimiento) por empresa. */
export const pucRebuildHierarchy = createServerFn({ method: "POST" })
  .middleware([requireSupabaseAuth])
  .inputValidator((input: { companyId: string }) => {
    if (!input?.companyId) throw new Error("companyId requerido");
    return input;
  })
  .handler(async ({ data, context }) => {
    pucPorEmpresa.clear();
    const { rebuildPucHierarchy } = await import("./puc-sync.server");
    return rebuildPucHierarchy(context.supabase, data.companyId);
  });

/** Cuentas del PUC de la empresa con su jerarquía, para la tabla de control de Integraciones. */
export const pucAccountsOverview = createServerFn({ method: "POST" })
  .middleware([requireSupabaseAuth])
  .inputValidator((input: { companyId: string }) => {
    if (!input?.companyId) throw new Error("companyId requerido");
    return input;
  })
  .handler(async ({ data, context }) => {
    type PucOverviewRow = {
      code: string;
      name: string;
      level: string | null;
      parent_code: string | null;
      has_children: boolean;
      is_movement: boolean;
      active: boolean;
      siigo_id: string | null;
      siigo_code: string | null;
      siigo_active: boolean | null;
      siigo_is_movement: boolean | null;
      siigo_seen_at: string | null;
      excel_active: boolean | null;
      synced_at: string | null;
    };
    const out: PucOverviewRow[] = [];
    for (let from = 0; ; from += 1000) {
      const { data: rows, error } = await context.supabase
        .from("puc_accounts")
        .select(
          "code, name, level, parent_code, has_children, is_movement, active, excel_active, siigo_id, siigo_code, synced_at, siigo_active, siigo_is_movement, siigo_seen_at",
        )
        .eq("company_id", data.companyId)
        .order("code")
        .range(from, from + 999);
      if (error) throw new Error(error.message);
      const chunk = rows ?? [];
      out.push(...chunk);
      if (chunk.length < 1000) break;
    }
    return out;
  });

export type SiigoPurchase = {
  id: string;
  number: string;
  date: string;
  supplier: string;
  total: number;
};

/** Importa centros de costo desde Siigo sin pisar los creados manualmente o por Excel. */
export const siigoImportCostCenters = createServerFn({ method: "POST" })
  .middleware([requireSupabaseAuth])
  .inputValidator((input: { companyId: string }) => {
    if (!input?.companyId) throw new Error("companyId requerido");
    return input;
  })
  .handler(async ({ data, context }) => {
    const { siigoGet, siigoUseCompany } = await import("./siigo.server");
    await siigoUseCompany(data.companyId);
    (await import("./siigo.server")).siigoOlvidarCatalogos();
    type CC = { id?: number | string; code?: string | number; name?: string; active?: boolean };
    const res = await siigoGet<CC[] | { results?: CC[] }>("/v1/cost-centers");
    const list = Array.isArray(res) ? res : (res.results ?? []);
    const rows = list
      .map((c) => ({
        company_id: data.companyId,
        code: String(c.code ?? c.id ?? "").trim(),
        name: String(c.name ?? "").trim() || `Centro ${c.code ?? c.id}`,
        source: "siigo",
      }))
      .filter((r) => r.code);
    if (rows.length === 0) return { imported: 0, skipped: 0 };

    const { data: existing } = await context.supabase
      .from("cost_centers")
      .select("code, source")
      .eq("company_id", data.companyId);
    const protectedCodes = new Set(
      (existing ?? []).filter((e) => e.source !== "siigo").map((e) => e.code),
    );
    const toUpsert = rows.filter((r) => !protectedCodes.has(r.code));
    if (toUpsert.length === 0) return { imported: 0, skipped: rows.length };

    const { error } = await context.supabase
      .from("cost_centers")
      .upsert(toUpsert, { onConflict: "company_id,code" });
    if (error) throw new Error(error.message);
    return { imported: toUpsert.length, skipped: rows.length - toUpsert.length };
  });

/**
 * Sincroniza las FORMAS DE PAGO reales de la empresa en Siigo (document_type=FC).
 * Nunca se inventan formas de pago: solo se guardan las configuradas en Siigo.
 */
export const siigoImportPaymentTypes = createServerFn({ method: "POST" })
  .middleware([requireSupabaseAuth])
  .inputValidator((input: { companyId: string }) => {
    if (!input?.companyId) throw new Error("companyId requerido");
    return input;
  })
  .handler(async ({ data, context }) => {
    const { siigoGet, siigoUseCompany } = await import("./siigo.server");
    await siigoUseCompany(data.companyId);
    (await import("./siigo.server")).siigoOlvidarCatalogos();
    type PayType = {
      id?: number | string;
      name?: string;
      type?: string;
      active?: boolean;
      due_date?: boolean;
      account?: { code?: string | number; name?: string } | null;
      account_code?: string | number;
    };
    const res = await siigoGet<PayType[] | { results?: PayType[] }>(
      "/v1/payment-types?document_type=FC",
    );
    const list = (Array.isArray(res) ? res : (res?.results ?? [])).filter((p) => p.id != null);
    const norm = (v: unknown) =>
      String(v ?? "")
        .toLowerCase()
        .normalize("NFD")
        .replace(/[\u0300-\u036f]/g, "");
    const rows = list.map((p) => {
      const texto = `${norm(p.name)} ${norm(p.type)}`;
      const contado = /contado|efectivo|caja|inmediat|cash/.test(texto);
      return {
        company_id: data.companyId,
        siigo_id: String(p.id),
        name: String(p.name ?? `Forma ${p.id}`).trim(),
        method: contado ? "contado" : "credito",
        type: p.type ? String(p.type) : null,
        account_code: String(p.account?.code ?? p.account_code ?? "").trim() || null,
        account_name: p.account?.name ?? null,
        active: p.active !== false,
        due_date_required: p.due_date === true || !contado,
        raw: p as unknown as never,
        synced_at: new Date().toISOString(),
      };
    });
    if (rows.length === 0) return { imported: 0 };
    const { error } = await context.supabase
      .from("siigo_payment_types")
      .upsert(rows, { onConflict: "company_id,siigo_id" });
    if (error) throw new Error(error.message);
    return { imported: rows.length };
  });

/** Formas de pago ya sincronizadas para la empresa (lectura para la interfaz). */
export const siigoSyncedPaymentTypes = createServerFn({ method: "POST" })
  .middleware([requireSupabaseAuth])
  .inputValidator((input: { companyId: string }) => {
    if (!input?.companyId) throw new Error("companyId requerido");
    return input;
  })
  .handler(async ({ data, context }) => {
    const { data: rows, error } = await context.supabase
      .from("siigo_payment_types")
      .select(
        "siigo_id, name, method, account_code, account_name, active, due_date_required, synced_at",
      )
      .eq("company_id", data.companyId)
      .order("name");
    if (error) throw new Error(error.message);
    return rows ?? [];
  });

/** Importa impuestos y retenciones desde Siigo sin pisar los definidos manualmente. */
export const siigoImportTaxes = createServerFn({ method: "POST" })
  .middleware([requireSupabaseAuth])
  .inputValidator((input: { companyId: string }) => {
    if (!input?.companyId) throw new Error("companyId requerido");
    return input;
  })
  .handler(async ({ data, context }) => {
    const { siigoGet, siigoUseCompany } = await import("./siigo.server");
    await siigoUseCompany(data.companyId);
    (await import("./siigo.server")).siigoOlvidarCatalogos();
    type Tax = {
      id?: number | string;
      name?: string;
      type?: string;
      percentage?: number;
      active?: boolean;
      // Siigo devuelve la cuenta contable con nombres distintos según el tipo de impuesto.
      account?: { code?: string | number; name?: string } | string | number;
      accounting_account?: { code?: string | number; name?: string } | string | number;
      account_code?: string | number;
      account_id?: string | number;
    };
    const res = await siigoGet<Tax[] | { results?: Tax[] }>("/v1/taxes");
    const list = Array.isArray(res) ? res : (res.results ?? []);
    console.log("[siigo][taxes] respuesta cruda:", JSON.stringify(res).slice(0, 4000));

    // Cuentas del PUC de la empresa, para resolver la cuenta contable por código o por nombre.
    const { data: puc } = await context.supabase
      .from("puc_accounts")
      .select("code, name")
      .eq("company_id", data.companyId);
    const pucCodes = new Set((puc ?? []).map((a) => a.code));
    // Movimientos de impuestos del auxiliar histórico (descripción = nombre del impuesto en Siigo).
    const historicoImpuestos = usoHistoricoDeImpuestos(
      await (async () => {
        const filas: Array<{
          account_code: string | null;
          description: string | null;
          detail: string | null;
        }> = [];
        for (let from = 0; ; from += 1000) {
          const { data: page, error: errHist } = await context.supabase
            .from("accounting_history")
            .select("account_code, description, detail")
            .eq("company_id", data.companyId)
            .or(
              "account_code.like.2408%,account_code.like.2365%,account_code.like.2367%,account_code.like.2368%,account_code.like.2369%",
            )
            .range(from, from + 999);
          if (errHist) break;
          filas.push(...((page ?? []) as typeof filas));
          if ((page ?? []).length < 1000) break;
        }
        return filas;
      })(),
    );

    // Empresas con el Excel de impuestos de Siigo como fuente (función «impuestos_excel_siigo»):
    // la sincronización solo trae identificadores, tarifa y estado; NUNCA deduce cuentas.
    const { data: emp } = await context.supabase
      .from("companies")
      .select("nit")
      .eq("id", data.companyId)
      .single();
    const soloExcel = (await import("@/empresas/registro")).funcionActiva(
      (emp as { nit: string | null } | null)?.nit,
      "impuestos_excel_siigo",
    );

    const readAccount = (v: Tax["account"]): { code: string | null; name: string | null } => {
      if (v == null) return { code: null, name: null };
      if (typeof v === "object") {
        return {
          code: v.code != null ? String(v.code).trim() : null,
          name: v.name ? String(v.name).trim() : null,
        };
      }
      const s = String(v).trim();
      return { code: /^\d+$/.test(s) ? s : null, name: /^\d+$/.test(s) ? null : s };
    };

    const resolveAccount = (t: Tax): { code: string | null; name: string | null } => {
      if (soloExcel) return { code: null, name: null };
      for (const candidate of [t.account, t.accounting_account, t.account_code, t.account_id]) {
        const parsed = readAccount(candidate as Tax["account"]);
        if (parsed.code || parsed.name) {
          // Si el código no existe en el PUC pero sí el nombre, intenta emparejar por nombre.
          if (parsed.code && pucCodes.has(parsed.code)) return parsed;
          if (parsed.name) {
            const byName = (puc ?? []).find(
              (a) => a.name.toLowerCase() === parsed.name!.toLowerCase(),
            );
            if (byName) return { code: byName.code, name: byName.name };
          }
          if (parsed.code) return parsed;
        }
      }
      // La API de Siigo no trae la cuenta del impuesto: historial de la empresa en Siigo
      // (auxiliar) y, si no, la cuenta del PUC con la misma tarifa y concepto. Nunca una
      // cuenta de otra tarifa ni la 621008 por defecto (cuentas-impuestos.ts).
      const elegida = cuentaParaImpuesto(
        t,
        (puc ?? []) as Array<{ code: string; name: string }>,
        historicoImpuestos,
      );
      if (elegida.code) return { code: elegida.code, name: elegida.name };
      return { code: null, name: null };
    };

    const rows = list
      .map((t) => {
        const account = resolveAccount(t);
        const syncedAt = new Date().toISOString();
        return {
          company_id: data.companyId,
          kind: String(t.type ?? "IVA").toLowerCase(),
          name: String(t.name ?? "").trim(),
          rate: Number(t.percentage ?? 0),
          account_code: account.code,
          active: t.active !== false,
          source: "siigo",
          siigo_id: t.id != null ? String(t.id) : null,
          siigo_name: String(t.name ?? "").trim() || null,
          siigo_code: t.id != null ? String(t.id) : null,
          siigo_synced_at: syncedAt,
        };
      })
      .filter((r) => r.name);
    console.log(
      "[siigo][taxes] impuestos con cuenta contable:",
      rows.filter((r) => r.account_code).length,
      "de",
      rows.length,
    );
    if (rows.length === 0) return { imported: 0, skipped: 0 };

    const { data: existing } = await context.supabase
      .from("tax_rates")
      .select("kind, name, source, account_code")
      .eq("company_id", data.companyId);
    // Sin coincidencia clara se conserva la cuenta ya guardada solo si es del grupo del
    // impuesto (2408 IVA, 2365/2367/2368 retenciones); una de otro grupo (p. ej. 621008) se quita.
    for (const r of rows) {
      if (r.account_code || soloExcel) continue;
      const previa = (existing ?? []).find(
        (e) => e.kind === r.kind && e.name === r.name,
      )?.account_code;
      const prefijos = prefijosDeImpuesto(r.kind);
      if (
        previa &&
        prefijos.some((p) => String(previa).startsWith(p)) &&
        pucCodes.has(String(previa))
      )
        r.account_code = String(previa);
    }
    const protectedKeys = new Set(
      (existing ?? []).filter((e) => e.source !== "siigo").map((e) => `${e.kind}|${e.name}`),
    );
    // Los impuestos manuales conservan su cuenta contable, pero sí reciben el
    // identificador real de Siigo cuando coinciden tipo y nombre.
    for (const r of rows) {
      if (!protectedKeys.has(`${r.kind}|${r.name}`) || !r.siigo_id) continue;
      await context.supabase
        .from("tax_rates")
        .update({
          siigo_id: r.siigo_id,
          siigo_name: r.siigo_name,
          siigo_code: r.siigo_code,
          siigo_synced_at: r.siigo_synced_at,
          rate: r.rate,
          active: r.active,
        })
        .eq("company_id", data.companyId)
        .eq("kind", r.kind)
        .eq("name", r.name);
    }
    const toUpsert = rows.filter((r) => !protectedKeys.has(`${r.kind}|${r.name}`));
    if (toUpsert.length === 0) return { imported: 0, skipped: rows.length };

    const { error } = await context.supabase
      .from("tax_rates")
      .upsert(toUpsert, { onConflict: "company_id,kind,name" });
    if (error) throw new Error(error.message);
    return { imported: toUpsert.length, skipped: rows.length - toUpsert.length };
  });

export const siigoListPurchases = createServerFn({ method: "POST" })
  .middleware([requireSupabaseAuth])
  .inputValidator((input: { companyId: string }) => {
    if (!input?.companyId) throw new Error("companyId requerido");
    return input;
  })
  .handler(async ({ data }): Promise<SiigoPurchase[]> => {
    const { siigoGet, siigoUseCompany } = await import("./siigo.server");
    await siigoUseCompany(data.companyId);
    type P = {
      id?: string;
      name?: string;
      number?: number | string;
      date?: string;
      total?: number;
      supplier?: { identification?: string; branch_office?: number };
    };
    const res = await siigoGet<{ results?: P[] }>("/v1/purchases?page_size=25");
    return (res.results ?? []).map((p) => ({
      id: String(p.id ?? p.number ?? crypto.randomUUID()),
      number: String(p.name ?? p.number ?? "—"),
      date: p.date ?? "",
      supplier: p.supplier?.identification ?? "—",
      total: Number(p.total ?? 0),
    }));
  });

export type SyncedTax = {
  id: string;
  kind: string;
  name: string;
  rate: number;
  siigoId: string | null;
  accountCode: string | null;
  active: boolean;
  syncedAt: string | null;
};

/** Impuestos sincronizados con Siigo para la empresa activa. */
export const siigoSyncedTaxes = createServerFn({ method: "POST" })
  .middleware([requireSupabaseAuth])
  .inputValidator((input: { companyId: string }) => {
    if (!input?.companyId) throw new Error("companyId requerido");
    return input;
  })
  .handler(async ({ data, context }): Promise<SyncedTax[]> => {
    const { data: rows, error } = await context.supabase
      .from("tax_rates")
      .select("id, kind, name, rate, siigo_id, siigo_synced_at, account_code, active")
      .eq("company_id", data.companyId)
      .order("kind")
      .order("rate");
    if (error) throw new Error(error.message);
    return (rows ?? []).map((r) => ({
      id: r.id,
      kind: r.kind,
      name: r.name,
      rate: Number(r.rate ?? 0),
      siigoId: r.siigo_id ?? null,
      accountCode: r.account_code ?? null,
      active: r.active !== false,
      syncedAt: r.siigo_synced_at ?? null,
    }));
  });

export type SiigoSyncResult = {
  ok: boolean;
  siigoId: string | null;
  siigoNumber: string | null;
  documentUrl: string | null;
  syncedAt: string | null;
  status: string;
  error: string | null;
  /** Resultado del flujo de terceros: si el proveedor se encontró o se creó en Siigo. */
  supplierAction?: "encontrado" | "creado" | null;
  supplierId?: string | null;
  supplierMessage?: string | null;
};

/** Envía a Siigo el comprobante contable ya aprobado de una factura. */
/** PUC por empresa para el envío a Siigo (vigencia corta; se borra al importar el PUC). */
const pucPorEmpresa = new Map<string, { vence: number; filas: unknown[] }>();

export const siigoSyncInvoice = createServerFn({ method: "POST" })
  .middleware([requireSupabaseAuth])
  .inputValidator((input: { invoiceId: string }) => {
    if (!input?.invoiceId) throw new Error("invoiceId requerido");
    return input;
  })
  .handler(async ({ data, context }): Promise<SiigoSyncResult> =>
    siigoSyncInvoiceCore(context.supabase as unknown as SupabaseClient<Database>, context.userId, data.invoiceId),
  );

/**
 * Envía una factura a Siigo. Es la MISMA lógica de «Causar en Siigo» de la aplicación, con todas sus
 * barreras (empresa, nota crédito, doble envío, duplicados, validaciones previas y lectura de
 * vuelta); la usa también el piloto automático con el cliente de servicio.
 */
export async function siigoSyncInvoiceCore(
  supabase: SupabaseClient<Database>,
  userId: string,
  invoiceId: string,
): Promise<SiigoSyncResult> {
    const {
      siigoGet,
      siigoGetCatalogo,
      siigoPost,
      siigoPurchaseDocumentInfo,
      siigoNextPurchaseNumber,
      siigoPurchasePaymentTypeId,
      siigoCostCenterId,
      calculateSiigoPurchaseTotals,
      buildSiigoPurchasePayload,
      siigoUseCompany,
    } = await import("./siigo.server");

    const { data: inv, error: invErr } = await supabase
      .from("invoices")
      .select(
        "raw_extraction, source_override, discount, id, company_id, cufe, prefix, number, issue_date, due_date, provider_nit, provider_name, provider_address, provider_city, provider_phone, provider_email, buyer_nit, buyer_name, notes, total, iva, impoconsumo, subtotal, retefuente, reteiva, reteica, cost_center, payment_form, payment_method, payment_type_id, payment_type_name, payable_account, status, siigo_status, siigo_id, siigo_number, siigo_document_url, siigo_synced_at, voucher_number, import_source, siigo_attempts, siigo_error_kind, advance_amount",
      )
      .eq("id", invoiceId)
      .single();
    if (invErr || !inv) throw new Error(invErr?.message ?? "Factura no encontrada.");

    // La conexión de Siigo se resuelve con las credenciales de la empresa dueña de la factura.
    await siigoUseCompany(inv.company_id);

    // Barrera de seguridad: la factura solo puede causarse en la empresa cuyo NIT coincide
    // con el NIT del comprador/adquiriente de la factura.
    const { data: empresa } = await supabase
      .from("companies")
      .select("id, name, nit, uses_cost_centers")
      .eq("id", inv.company_id)
      .maybeSingle();
    const chequeoEmpresa = checkInvoiceCompany(empresa, inv);
    const incAlGasto = funcionActiva(empresa?.nit ?? null, "impoconsumo_al_gasto");
    // Compras de inventario: renglones de producto con cuentas 14 y productos nuevos creados en Siigo.
    const inventario = funcionActiva(empresa?.nit ?? null, "productos_inventario");
    // Compras siempre por pagar: nunca se envían pagadas; el pago se hace con el RP.
    const siemprePorPagar = funcionActiva(empresa?.nit ?? null, "compras_por_pagar");
    const mensaje = motivoBloqueoEmpresa(chequeoEmpresa);
    if (mensaje) {
      await supabase
        .from("invoices")
        .update({
          siigo_status: "error",
          siigo_error: `RECHAZADA — EMPRESA INCORRECTA. ${mensaje}`,
          siigo_error_kind: "sin_crear",
        })
        .eq("id", inv.id);
      throw new Error(mensaje);
    }

    // Barrera: una nota crédito de compra nunca se envía a Siigo como factura de compra.
    // La API de Siigo no crea notas crédito de compra; se registran manualmente en Siigo.
    if (!inv.siigo_id && !inv.siigo_number && notaCreditoGuardada(inv)) {
      const aviso = mensajeNotaCredito({
        numero: [inv.prefix, inv.number].filter(Boolean).join("") || null,
        proveedor: inv.provider_name,
        nit: inv.provider_nit,
        total: inv.total,
        estado: await estadoFacturaAfectada(
          supabase,
          inv.company_id,
          inv.provider_nit,
          facturaReferidaEnTexto(inv.notes),
        ),
      });
      await supabase
        .from("invoices")
        .update({ siigo_status: "error", siigo_error: aviso, siigo_error_kind: "sin_crear" })
        .eq("id", inv.id);
      throw new Error(aviso);
    }

    // Protección contra doble envío: si ya está sincronizada o ya tiene consecutivo real
    // devuelto por Siigo, no se vuelve a crear otro comprobante.
    if (
      inv.siigo_status === "sincronizada" ||
      inv.status === "sincronizada" ||
      inv.siigo_id ||
      inv.siigo_number
    ) {
      if (
        inv.siigo_status !== "sincronizada" &&
        inv.status !== "sincronizada" &&
        inv.status !== "historico"
      )
        throw new Error(
          "Diferencia Siigo: ya existe un documento creado pendiente de verificar. No se reenviará.",
        );
      return {
        ok: true,
        siigoId: inv.siigo_id ?? null,
        siigoNumber: inv.siigo_number ?? null,
        documentUrl: inv.siigo_document_url ?? null,
        syncedAt: inv.siigo_synced_at ?? null,
        status: "sincronizada",
        error: `Esta factura ya fue causada en Siigo. Consecutivo: ${inv.siigo_number ?? inv.siigo_id}`,
      };
    }

    if (inv.cufe?.trim()) {
      const { data: duplicates, error: duplicateError } = await supabase
        .from("invoices")
        .select("id, siigo_id, siigo_number, siigo_status")
        .eq("company_id", inv.company_id)
        .eq("cufe", inv.cufe.trim())
        .neq("id", inv.id);
      if (duplicateError) throw new Error(duplicateError.message);
      if (
        duplicates?.some(
          (d) =>
            d.siigo_id ||
            d.siigo_number ||
            d.siigo_status === "sincronizada" ||
            d.siigo_status === "sincronizando",
        )
      )
        throw new Error(
          "El CUFE ya fue enviado a Siigo o tiene un envío en curso. No se enviará nuevamente.",
        );
    }
    const { data: purchaseLines, error: purchaseLinesError } = await supabase
      .from("invoice_lines")
      .select("account_code, item_type")
      .eq("invoice_id", inv.id);
    if (purchaseLinesError) throw new Error(purchaseLinesError.message);
    const expenseErrors = purchaseLineErrors(purchaseLines ?? [], inventario);
    if (expenseErrors.length) throw new Error(expenseErrors.join("\n"));

    const { data: journal, error: jErr } = await supabase
      .from("journal_lines")
      .select("id, account_code, account_name, debit, credit, cost_center")
      .eq("invoice_id", invoiceId)
      .order("position");
    if (jErr) throw new Error(jErr.message);
    if (!journal || journal.length === 0)
      throw new Error("La factura no tiene asiento contable generado.");
    const sourceValidation = validateStoredJournal(inv, journal);
    if (sourceValidation[0]) throw new Error(sourceValidation.join("\n"));

    // Flujo obligatorio: BORRADOR → APROBADO → CAUSADO → SINCRONIZADO → HISTÓRICO.
    // Solo se envía a Siigo lo que ya tiene comprobante interno de causación.
    if (!inv.voucher_number || (inv.status !== "causada" && inv.status !== "error")) {
      throw new Error(
        "La factura debe estar causada (con comprobante interno) antes de sincronizarla con Siigo.",
      );
    }

    // Validación bloqueante: la compra en Siigo exige el número real de la
    // factura del proveedor (nunca un consecutivo interno de la aplicación).
    if (!String(inv.number ?? "").trim()) {
      const sinNumero =
        "No se puede causar la factura porque no tiene número de factura del proveedor.";
      await supabase
        .from("invoices")
        .update({ siigo_status: "error", siigo_error: sinNumero, siigo_error_kind: "sin_crear" })
        .eq("id", inv.id);
      throw new Error(sinNumero);
    }

    // Envío interrumpido: antes de reintentar hay que confirmar en Siigo que no quedó creado.
    if (inv.siigo_error_kind === "interrumpido") {
      throw new Error(
        "Envío interrumpido: consulte Siigo antes de reintentar para no duplicar el documento.",
      );
    }

    // Protección contra doble clic / envíos simultáneos.
    if (inv.siigo_status === "sincronizando") {
      throw new Error(
        "Esta factura ya se está enviando a Siigo. Espere el resultado del envío en curso.",
      );
    }

    // Las cuentas base del PUC colombiano pueden no existir con el mismo nivel
    // de detalle en Siigo. Antes de enviar, cambia únicamente esos códigos base
    // por la cuenta equivalente que ya fue importada desde esta empresa.
    // El PUC se lee completo por páginas: una lista parcial haría ver como
    // inexistentes cuentas que sí están importadas (por ejemplo 621008).
    type PucRow = {
      code: string;
      name: string;
      active: boolean;
      has_children: boolean;
      is_movement: boolean;
      siigo_id: string | null;
      siigo_code: string | null;
      parent_code: string | null;
      siigo_active: boolean | null;
      siigo_is_movement: boolean | null;
      siigo_seen_at: string | null;
      excel_active: boolean | null;
    };
    // El PUC de la empresa se lee una vez por lote (60 s): antes se descargaba completo
    // para cada factura enviada a Siigo.
    const pucGuardado = pucPorEmpresa.get(inv.company_id);
    const companyAccounts: PucRow[] =
      pucGuardado && pucGuardado.vence > Date.now() ? (pucGuardado.filas as PucRow[]) : [];
    for (let from = 0; !companyAccounts.length || from > 0; from += 1000) {
      const { data: page, error: accountsErr } = await supabase
        .from("puc_accounts")
        .select(
          "code, name, active, has_children, is_movement, siigo_id, siigo_code, parent_code, excel_active, siigo_active, siigo_is_movement, siigo_seen_at",
        )
        .eq("company_id", inv.company_id)
        .order("code")
        .range(from, from + 999);
      if (accountsErr)
        throw new Error(`No fue posible validar el PUC de Siigo: ${accountsErr.message}`);
      const chunk = (page ?? []) as PucRow[];
      companyAccounts.push(...chunk);
      if (chunk.length < 1000) {
        pucPorEmpresa.set(inv.company_id, { vence: Date.now() + 60_000, filas: companyAccounts });
        break;
      }
    }

    const accounts = companyAccounts ?? [];

    // Una línea en cero (por ejemplo una retención que no aplica) no se envía a
    // Siigo, así que su cuenta no debe validarse ni bloquear la sincronización.
    const lineaSinValor = (line: { debit: number | null; credit: number | null }) =>
      esCeroCOP(line.debit) && esCeroCOP(line.credit);

    const resolvedJournal = journal.map((line) => {
      if (lineaSinValor(line)) return { ...line };
      const resolution = resolveOperationalAccount(accounts, line.account_code);
      if (!resolution.valid || !resolution.operationalAccount)
        throw new Error(
          resolution.message ?? `La cuenta ${line.account_code} no es operativa en Siigo.`,
        );
      return { ...line, account_code: resolution.operationalAccount };
    });

    const replacements = resolvedJournal.filter(
      (line, index) => line.account_code !== journal[index]?.account_code,
    );
    if (replacements.length > 0) {
      console.log(
        "[siigo][causacion] cuentas base reemplazadas:",
        replacements.map((line) => ({ id: line.id, account_code: line.account_code })),
      );
      // Trazabilidad: queda registro de la cuenta sugerida, la utilizada y el motivo.
      await supabase.from("account_resolutions").insert(
        replacements.map((line, index) => ({
          company_id: inv.company_id,
          invoice_id: inv.id,
          suggested_code: journal.find((j) => j.id === line.id)?.account_code ?? line.account_code,
          used_code: line.account_code,
          reason: `La cuenta ${journal.find((j) => j.id === line.id)?.account_code ?? ""} tiene cuentas auxiliares activas y no permite movimiento.`,
          siigo_id: companyAccounts?.find((a) => a.code === line.account_code)?.siigo_id ?? null,
          siigo_code:
            companyAccounts?.find((a) => a.code === line.account_code)?.siigo_code ??
            line.account_code,
        })),
      );
      const updates = await Promise.all(
        replacements.map((line) =>
          supabase
            .from("journal_lines")
            .update({ account_code: line.account_code })
            .eq("id", line.id),
        ),
      );
      const updateError = updates.find((result) => result.error)?.error;
      if (updateError)
        throw new Error(`No fue posible guardar las cuentas equivalentes: ${updateError.message}`);
    }

    // Validación contable bloqueante: toda cuenta enviada a Siigo debe ser de movimiento,
    // activa y pertenecer al PUC de esta empresa. No hay excepciones por código:
    // toda cuenta debe existir realmente en la fuente única de esta empresa.
    if ((companyAccounts ?? []).length > 0) {
      const problemas: string[] = [];
      for (const line of resolvedJournal) {
        if (lineaSinValor(line)) continue;
        const check = validarCuenta(companyAccounts ?? [], line.account_code);
        if (!check.ok && check.problema) problemas.push(check.problema);
      }
      if (problemas.length > 0) {
        const mensajeCuentas =
          "NO SE PUEDE CAUSAR EN SIIGO.\n" +
          problemas.join("\n") +
          "\nAcción: seleccione una cuenta auxiliar activa en la pantalla de causación.";
        await supabase
          .from("invoices")
          .update({
            siigo_status: "error",
            siigo_error: mensajeCuentas,
            siigo_error_kind: "sin_crear",
          })
          .eq("id", inv.id);
        throw new Error(mensajeCuentas);
      }
    }

    const { data: lock } = await supabase
      .from("invoices")
      .update({
        siigo_status: "sincronizando",
        siigo_error: null,
        siigo_error_kind: null,
        siigo_attempts: Number(inv.siigo_attempts ?? 0) + 1,
        siigo_last_attempt_at: new Date().toISOString(),
      })
      .eq("id", invoiceId)
      .neq("siigo_status", "sincronizando")
      .neq("siigo_status", "sincronizada")
      .select("id");
    if (!lock?.length) {
      throw new Error("Esta factura ya se está enviando a Siigo o ya fue sincronizada.");
    }

    let siigoAttemptTrace: Record<string, unknown> = {
      invoice_id: invoiceId,
      company_id: inv.company_id,
      iniciado_at: new Date().toISOString(),
      resultado: "preparando",
    };
    let tercero: { id: string; action: "encontrado" | "creado"; message: string } | null = null;
    try {
      // PASO 1 — TERCERO EN SIIGO: buscar por documento y crearlo automáticamente
      // si no existe. Sin identificador de tercero no se envía la compra.
      const { siigoEnsureCustomer, normalizeNit } = await import("./siigo-customers.server");
      const { data: proveedorLocal } = await supabase
        .from("providers")
        .select("id, nit, name, address, city, phone, email, siigo_id")
        .eq("company_id", inv.company_id)
        .eq("nit", String(inv.provider_nit ?? ""))
        .maybeSingle();
      const ensured = await siigoEnsureCustomer({
        nit: inv.provider_nit ?? proveedorLocal?.nit ?? null,
        name: inv.provider_name ?? proveedorLocal?.name ?? null,
        address: proveedorLocal?.address ?? inv.provider_address ?? null,
        city: proveedorLocal?.city ?? inv.provider_city ?? null,
        phone: proveedorLocal?.phone ?? inv.provider_phone ?? null,
        email: proveedorLocal?.email ?? inv.provider_email ?? null,
      });
      tercero = { id: ensured.id, action: ensured.action, message: ensured.message };
      console.log("[siigo][terceros]", ensured.action, ensured.identification, "→", ensured.id);
      // Relación persistida: en próximas facturas se reutiliza el tercero de Siigo.
      await supabase.from("providers").upsert(
        {
          company_id: inv.company_id,
          nit: String(inv.provider_nit ?? normalizeNit(inv.provider_nit)),
          name: inv.provider_name ?? proveedorLocal?.name ?? "Sin nombre",
          siigo_id: ensured.id,
          siigo_synced_at: new Date().toISOString(),
          siigo_sync_status: ensured.action,
        },
        { onConflict: "company_id,nit" },
      );
      siigoAttemptTrace = {
        ...siigoAttemptTrace,
        tercero: {
          nit: inv.provider_nit,
          nombre: inv.provider_name,
          siigo_id: ensured.id,
          resultado: ensured.action,
          mensaje: ensured.message,
        },
      };

      const documentInfo = await siigoPurchaseDocumentInfo();

      const documentId = documentInfo.id;
      // Si el tipo de documento FC no numera automáticamente, Siigo exige `number`.
      let documentNumber: number | null = documentInfo.automaticNumber
        ? null
        : await siigoNextPurchaseNumber(documentId, documentInfo.consecutive);
      type SiigoTax = {
        id?: number | string;
        name?: string;
        type?: string;
        percentage?: number;
        active?: boolean;
        account?: { code?: string | number } | string | number;
        accounting_account?: { code?: string | number } | string | number;
        account_code?: string | number;
      };
      // FUENTE OFICIAL: el impuesto exacto (por ID) elegido en cada renglón de la factura.
      const { data: lineasImpuesto } = await supabase
        .from("invoice_lines")
        .select(
          "position, iva, retention, iva_tax_id, iva_siigo_id, iva_siigo_name, iva_tax_rate, iva_operational_account, ret_tax_id, ret_siigo_id, ret_siigo_name, ret_tax_kind, ret_tax_name, ret_tax_rate, ret_operational_account",
        )
        .eq("invoice_id", invoiceId)
        .order("position");
      const idsImpuestos = Array.from(
        new Set(
          (lineasImpuesto ?? [])
            .flatMap((l) => [l.iva_tax_id, l.ret_tax_id])
            .filter((v): v is string => Boolean(v)),
        ),
      );
      const { data: impuestosSeleccionados } = idsImpuestos.length
        ? await supabase
            .from("tax_rates")
            .select("id, kind, name, rate, account_code, siigo_id, siigo_name, active")
            .in("id", idsImpuestos)
        : {
            data: [] as {
              id: string;
              kind: string;
              name: string;
              rate: number;
              account_code: string | null;
              siigo_id: string | null;
              siigo_name: string | null;
              active: boolean;
            }[],
          };
      const impuestoPorId = new Map((impuestosSeleccionados ?? []).map((t) => [t.id, t]));
      const siigoIdDelImpuesto = (taxId: string | null | undefined, guardado?: string | null) => {
        if (guardado) return guardado;
        const t = taxId ? impuestoPorId.get(taxId) : undefined;
        return t?.siigo_id ?? null;
      };

      const ivaLineIndex = resolvedJournal.findIndex((line) => {
        const name = String(line.account_name ?? "").toLowerCase();
        return (
          Number(line.debit ?? 0) > 0 &&
          (name.includes("iva") ||
            line.account_code.startsWith("2408") ||
            line.account_code.startsWith("621008"))
        );
      });
      let ivaTaxId: number | string | null = null;
      let ivaTaxRate = 0;
      let ivaTaxName: string | null = null;
      // Cada renglón envía el ID de Siigo del impuesto exacto que se le seleccionó.
      const ivaSiigoPorPosicion = new Map<number, number | string>();
      const ivaSinIdSiigo: Array<{ position: number; nombre: string; tarifa: number }> = [];
      for (const l of lineasImpuesto ?? []) {
        if (!(Number(l.iva ?? 0) > 0) || !l.iva_tax_id) continue;
        const registro = impuestoPorId.get(l.iva_tax_id);
        const siigoId = siigoIdDelImpuesto(l.iva_tax_id, l.iva_siigo_id);
        if (!siigoId) {
          // Impuesto local (p. ej. importado del Excel) sin id de Siigo: se resuelve más abajo contra el
          // catálogo de impuestos de Siigo (misma tarifa y nombre más parecido).
          ivaSinIdSiigo.push({
            position: Number(l.position ?? 0),
            nombre: String(l.iva_siigo_name ?? registro?.name ?? l.iva_tax_id),
            tarifa: Number(l.iva_tax_rate ?? registro?.rate ?? 0),
          });
          continue;
        }
        ivaSiigoPorPosicion.set(Number(l.position ?? 0), siigoId);
        if (ivaTaxId == null) {
          ivaTaxId = siigoId;
          ivaTaxRate = Number(l.iva_tax_rate ?? registro?.rate ?? 0);
          ivaTaxName = l.iva_siigo_name ?? registro?.name ?? null;
          console.log("[siigo][iva] impuesto seleccionado por ID:", {
            tax_id: l.iva_tax_id,
            cuenta: l.iva_operational_account,
            tarifa: ivaTaxRate,
            siigo_id: siigoId,
          });
        }
      }
      // Resolve only source-declared rates; never use IVA / document total as a tariff.
      const source = effectiveSource(inv.raw_extraction, inv.source_override);
      const taxResponse = await siigoGetCatalogo<SiigoTax[] | { results?: SiigoTax[] }>(
        "/v1/taxes",
      );
      const purchaseTaxes = (
        Array.isArray(taxResponse) ? taxResponse : (taxResponse.results ?? [])
      ).filter((t) => t.id != null && t.active !== false);
      // IVA local sin id de Siigo: mismo porcentaje en el catálogo de Siigo; si hay varios, el de nombre más parecido.
      for (const f of ivaSinIdSiigo) {
        const elegido = elegirIvaSiigoPorNombre(purchaseTaxes, f.nombre, f.tarifa);
        if (!elegido.ok)
          throw new Error(
            `El impuesto de IVA "${f.nombre}" no tiene su identificador de Siigo y ${elegido.motivo} Sincroniza los impuestos desde Integraciones.`,
          );
        ivaSiigoPorPosicion.set(f.position, elegido.id);
        console.log("[siigo][iva] impuesto sin id resuelto por tarifa/nombre:", f.nombre, "→", elegido.id, elegido.nombre);
        if (ivaTaxId == null) {
          ivaTaxId = elegido.id;
          ivaTaxRate = f.tarifa;
          ivaTaxName = elegido.nombre;
        }
      }
      for (const line of lineasImpuesto ?? []) {
        const position = Number(line.position ?? 0);
        if (!(Number(line.iva) > 0) || ivaSiigoPorPosicion.has(position)) continue;
        const rate = source?.lines[position]?.iva_rate ?? line.iva_tax_rate;
        const matches = purchaseTaxes.filter(
          (t) =>
            /iva/i.test(`${t.type ?? ""} ${t.name ?? ""}`) &&
            !/rete|withhold/i.test(`${t.type ?? ""} ${t.name ?? ""}`) &&
            rate != null &&
            Number(t.percentage) === Number(rate),
        );
        const match = matches.length === 1 ? matches[0] : undefined;
        if (match?.id == null)
          throw new Error(
            `Renglón ${position + 1}: seleccione el IVA exacto de la fuente. No se inferirá una tarifa del total de la factura.`,
          );
        ivaSiigoPorPosicion.set(position, match.id);
        if (ivaTaxId == null) {
          ivaTaxId = match.id;
          ivaTaxRate = Number(match.percentage);
          ivaTaxName = match.name ?? null;
        }
      }
      if (!inv.provider_nit)
        throw new Error(
          "La factura no tiene NIT de proveedor; Siigo lo exige para la factura de compra.",
        );

      // Renglones de la factura de compra: se usan las cuentas de gasto/costo
      // seleccionadas por la IA (líneas del detalle) y, si no existen, los
      // débitos del asiento excluyendo impuestos y proveedores.
      const { data: invoiceLines } = await supabase
        .from("invoice_lines")
        .select(
          "code, description, quantity, unit_value, discount, iva, impoconsumo, account_code, account_name, item_type, position",
        )
        .eq("invoice_id", invoiceId)
        .order("position");

      const esCuentaFiscal = (code: string) => /^(2205|2365|2367|2368|2408|621008)/.test(code);
      // Toda cuenta de detalle pasa por el mismo resolvedor central utilizado
      // por el comprobante y la validación previa.
      const cuentaDelRenglon = (code: string) => {
        const resolution = resolveOperationalAccount(accounts, code);
        if (!resolution.valid || !resolution.operationalAccount)
          throw new Error(resolution.message ?? `La cuenta ${code} no es operativa en Siigo.`);
        return resolution.operationalAccount;
      };

      // Catálogo local de productos: la cuenta PUC y el código de producto son
      // campos distintos y nunca se intercambian.
      const { data: catalogo } = await supabase
        .from("products")
        .select("id, code, name, active, category_id, category, account_code, account_name")
        .eq("company_id", inv.company_id)
        .range(0, 19999);
      const porCodigo = new Map((catalogo ?? []).map((p) => [String(p.code ?? "").trim(), p]));

      // Si un renglón de producto no está en el catálogo local, se consulta
      // directamente en Siigo y se crea/actualiza automáticamente.
      const faltantes = Array.from(
        new Set(
          (invoiceLines ?? [])
            .filter((l) => {
              const t = normalizeItemType(l.item_type);
              return t === "producto" || t === "servicio";
            })
            .map((l) => String(l.code ?? "").trim())
            .filter((code) => code && !porCodigo.has(code)),
        ),
      );
      if (faltantes.length > 0) {
        const { fetchSiigoProductByCode, upsertSiigoProducts } =
          await import("./siigo-products.server");
        const encontrados = [];
        for (const code of faltantes) {
          try {
            const p = await fetchSiigoProductByCode(code);
            if (p) encontrados.push(p);
          } catch (e) {
            console.log("[siigo][productos] Error consultando producto", code, e);
          }
        }
        if (encontrados.length > 0) {
          await upsertSiigoProducts(supabase, inv.company_id, encontrados);
          const { data: recargado } = await supabase
            .from("products")
            .select("id, code, name, active, category_id, category, account_code, account_name")
            .eq("company_id", inv.company_id)
            .in("code", faltantes);
          for (const p of recargado ?? []) porCodigo.set(String(p.code ?? "").trim(), p);
        }
      }

      // Inventario: productos que no existían en el catálogo (decididos en el borrador)
      // se crean ahora en Siigo, en el grupo de inventario del producto más parecido.
      const productosNuevos = Object.values(
        (
          inv.raw_extraction as {
            productos_nuevos?: Record<
              string,
              { codigo: string; nombre: string; tipo: string; grupo: string | null; cuenta: string }
            >;
          } | null
        )?.productos_nuevos ?? {},
      ).filter(
        (pn) =>
          pn?.codigo &&
          !porCodigo.has(pn.codigo) &&
          (invoiceLines ?? []).some((l) => String(l.code ?? "").trim() === pn.codigo),
      );
      if (inventario && productosNuevos.length) {
        const { fetchSiigoProductByCode } = await import("./siigo-products.server");
        type Grupo = {
          id?: number | undefined;
          name?: string | undefined;
          active?: boolean | undefined;
        };
        const gruposResp = await siigoGetCatalogo<Grupo[] | { results?: Grupo[] }>(
          "/v1/account-groups",
        );
        const grupos = (Array.isArray(gruposResp) ? gruposResp : (gruposResp.results ?? [])).filter(
          (g) => g.id && g.active !== false,
        );
        const normal = (x: string | null | undefined) =>
          String(x ?? "")
            .normalize("NFD")
            .replace(/[\u0300-\u036f]/g, "")
            .toLowerCase()
            .trim();
        // Grupo más usado por los productos de la empresa (si el producto nuevo no trae uno).
        const { data: categorias } = await supabase
          .from("products")
          .select("category")
          .eq("company_id", inv.company_id)
          .eq("kind", "producto")
          .not("category", "is", null)
          .limit(5000);
        const conteo = new Map<string, number>();
        for (const c of categorias ?? [])
          conteo.set(normal(c.category), (conteo.get(normal(c.category)) ?? 0) + 1);
        const grupoFrecuente = [...conteo].sort((a, b) => b[1] - a[1])[0]?.[0] ?? null;
        // Varios productos nuevos de la misma compra se crean a la vez (hasta 3); si uno
        // falla, la compra no se envía y el mensaje dice cuál producto y por qué.
        const { enParalelo } = await import("./concurrencia");
        const fallosProducto: string[] = [];
        await enParalelo(productosNuevos, 3, async (pn) => {
          try {
            let existente = await fetchSiigoProductByCode(pn.codigo).catch(() => null);
            let grupo =
              grupos.find((g) => normal(g.name) === normal(pn.grupo)) ??
              grupos.find((g) => normal(g.name) === grupoFrecuente) ??
              grupos[0];
            if (!existente) {
              if (!grupo?.id) throw new Error("no hay grupos de inventario activos en Siigo.");
              const creado = await siigoPost<{ id?: string; code?: string; name?: string }>(
                "/v1/products",
                {
                  code: pn.codigo,
                  // Sin comillas de pulgadas ni caracteres especiales (Siigo: invalid_name).
                  name: nombreProductoSiigo(pn.nombre),
                  account_group: grupo.id,
                  type: pn.tipo === "servicio" ? "Service" : "Product",
                  stock_control: pn.tipo !== "servicio",
                },
              );
              existente = {
                code: creado.code ?? pn.codigo,
                name: creado.name ?? pn.nombre,
                type: pn.tipo === "servicio" ? "Service" : "Product",
                active: true,
                ...(creado.id ? { id: creado.id } : {}),
              };
            } else if (existente.account_group?.name) {
              grupo = { id: existente.account_group.id, name: existente.account_group.name };
            }
            if (!existente) return;
            const fila = {
              company_id: inv.company_id,
              code: String(existente.code ?? pn.codigo),
              name: String(existente.name ?? pn.nombre),
              kind: pn.tipo === "servicio" ? "servicio" : "producto",
              category: grupo?.name ?? null,
              account_code: pn.cuenta,
              active: true,
              source: "siigo",
              siigo_id: existente.id ? String(existente.id) : null,
            };
            const { data: guardado } = await supabase
              .from("products")
              .upsert(fila as never, { onConflict: "company_id,code" })
              .select("id, code, name, active, category_id, category, account_code, account_name")
              .maybeSingle();
            porCodigo.set(
              fila.code,
              (guardado ?? { ...fila, id: "", category_id: null, account_name: null }) as never,
            );
            console.log(
              "[siigo][productos] producto creado para la compra",
              pn.codigo,
              grupo?.name,
            );
          } catch (e) {
            fallosProducto.push(
              `${pn.codigo} «${nombreProductoSiigo(pn.nombre)}»: ${e instanceof Error ? e.message : String(e)}`,
            );
          }
        });
        if (fallosProducto.length)
          throw new Error(
            `No se pudo crear en Siigo el/los producto(s) nuevo(s) de la compra; la factura no se envió. ${fallosProducto.join(" | ")}`,
          );
      }

      // IVA capitalizado (regla del proveedor): el IVA no viaja como impuesto, sino como
      // un renglón adicional sin impuestos en la misma cuenta del activo.
      const { data: reglaCapitalizado } = await supabase
        .from("provider_rules")
        .select("iva_account")
        .eq("company_id", inv.company_id)
        .eq("provider_nit", String(inv.provider_nit ?? "").replace(/\D/g, ""))
        .eq("active", true)
        .eq("iva_treatment", "capitalizado")
        .limit(1)
        .maybeSingle();
      // Solo se capitaliza cuando la compra es de activo (15-17); si el usuario la pasó a gasto,
      // el IVA viaja como impuesto normal del renglón.
      const esCompraDeActivo =
        (invoiceLines ?? []).length > 0 &&
        (invoiceLines ?? []).every((l) => /^1[5-7]/.test(String(l.account_code ?? "")));
      const ivaCapitalizado =
        reglaCapitalizado && esCompraDeActivo && Number(inv.iva ?? 0) > 0 ? roundCOP(inv.iva) : 0;
      const renglonesSinRetencion = new Set<number>();

      type Renglon = {
        type: "Product" | "Account";
        code: string;
        account_code: string;
        description: string;
        quantity: number;
        price: number;
        discount: number;
        tax_ids: Array<number | string>;
        item_type: string;
      };

      // Renglones «producto» sin producto elegido: se busca el producto que ese proveedor ya usó
      // antes con la misma cuenta (historial de sus compras), si existe en el catálogo.
      const productoPorCuentaHistorial = new Map<string, string>();
      const productosDelProveedor = new Set<string>();
      const sinProducto = (invoiceLines ?? []).filter((l) => {
        const t = normalizeItemType(l.item_type);
        const c = String(l.code ?? "").trim();
        // Sin código, o con un código que no es un producto de Siigo (p. ej. el código interno del proveedor).
        return (t === "producto" || t === "servicio") && (!c || !porCodigo.has(c));
      });
      if (sinProducto.length && inv.provider_nit) {
        const { data: previas } = await supabase
          .from("invoices")
          .select("id")
          .eq("company_id", inv.company_id)
          .eq("provider_nit", inv.provider_nit)
          .neq("id", inv.id)
          .order("created_at", { ascending: false })
          .limit(60);
        const ids = (previas ?? []).map((x) => x.id);
        if (ids.length) {
          const { data: lineas } = await supabase
            .from("invoice_lines")
            .select("invoice_id, account_code, code, item_type")
            .in("invoice_id", ids)
            .in("item_type", ["producto", "servicio"])
            .not("code", "is", null);
          const orden = new Map(ids.map((id, k) => [id, k]));
          const ordenadas = [...(lineas ?? [])].sort(
            (a, b) => (orden.get(a.invoice_id) ?? 99) - (orden.get(b.invoice_id) ?? 99),
          );
          for (const x of ordenadas) {
            const c = String(x.code ?? "").trim();
            const cta = String(x.account_code ?? "");
            if (c && porCodigo.has(c)) productosDelProveedor.add(c);
            if (c && cta && porCodigo.has(c) && !productoPorCuentaHistorial.has(cta))
              productoPorCuentaHistorial.set(cta, c);
          }
        }
      }

      const items: Renglon[] = (invoiceLines ?? []).length
        ? (invoiceLines ?? []).map((l, i) => {
            const tipo = normalizeItemType(l.item_type);
            const cuenta = cuentaDelRenglon(l.account_code ?? "");
            const esProducto = tipo === "producto" || tipo === "servicio";
            let productCode = String(l.code ?? "").trim();
            if (esProducto) {
              if (!productCode || !porCodigo.has(productCode)) {
                // Renglón clasificado como producto sin producto elegido: se toma el producto
                // activo del catálogo cuya cuenta es la del renglón (el más parecido a la
                // descripción); si no hay uno claro, se pide elegirlo en el borrador.
                const elegido =
                  productoPorCuentaHistorial.get(cuenta) ??
                  // El proveedor siempre ha usado un único producto: ese, aunque la cuenta del renglón sea otra.
                  (productosDelProveedor.size === 1 ? [...productosDelProveedor][0] : undefined) ??
                  productoDelCatalogo(
                    [...porCodigo.values()] as never,
                    cuenta,
                    String(l.description ?? ""),
                  );
                if (!elegido) {
                  if (/^(621008|2408)/.test(cuenta))
                    throw new Error(
                      `Renglón ${i + 1} («${String(l.description ?? "").slice(0, 60)}»): tiene la cuenta ${cuenta}, que es de IVA y no de gasto/costo, y está como producto sin producto de Siigo. Cambie la cuenta del renglón (menú «Aplicar a todos» de la columna Cuenta contable) y elija el producto, o cámbielo a gasto.`,
                    );
                  throw new Error(
                    `Renglón ${i + 1} («${String(l.description ?? "").slice(0, 60)}»): está como producto pero no tiene producto de Siigo asignado y no hay uno claro para la cuenta ${cuenta || "(sin cuenta)"}. Elija el producto en el borrador (o cámbielo a gasto) y vuelva a causar.`,
                  );
                }
                productCode = elegido;
                console.log("[siigo][productos] renglón sin código → producto del catálogo", elegido);
              }
              const prod = porCodigo.get(productCode);
              if (!prod) {
                throw new Error(
                  `Renglón ${i + 1}: el producto ${productCode} no existe en Siigo. Debe sincronizar o crear el producto en Siigo antes de causar.`,
                );
              }
              if (prod.active === false) {
                throw new Error(
                  `Renglón ${i + 1}: el producto ${productCode} está inactivo en Siigo.`,
                );
              }
              if (!cuenta) {
                throw new Error(
                  `Renglón ${i + 1}: falta la cuenta contable interna del producto ${productCode}.`,
                );
              }
            } else if (!cuenta) {
              throw new Error(`Renglón ${i + 1}: falta la cuenta contable.`);
            }
            return {
              type: esProducto ? "Product" : "Account",
              // Producto → código real del producto. Cuenta/gasto/activo → cuenta PUC.
              code: esProducto ? productCode : cuenta,
              account_code: cuenta,
              description: (l.description ?? l.account_name ?? `Cuenta ${cuenta}`) as string,
              quantity: Number(l.quantity ?? 1) || 1,
              price: Number(l.unit_value ?? 0),
              discount: Number(l.discount ?? 0),
              tax_ids: (() => {
                const ids: Array<string | number> = [];
                const ivaId = ivaSiigoPorPosicion.get(Number(l.position ?? i));
                if (Number(l.iva) > 0 && !ivaCapitalizado) {
                  if (ivaId == null)
                    throw new Error(`Renglón ${i + 1}: falta el IVA exacto de Siigo.`);
                  ids.push(ivaId);
                }
                // Empresas con "impoconsumo_al_gasto" (p. ej. LED LIGHTS): nunca se envía el
                // impuesto INC; adaptPurchaseItems lo suma como mayor costo en la misma cuenta.
                if (Number(l.impoconsumo) > 0 && !incAlGasto) {
                  const base =
                    Number(l.quantity ?? 1) * Number(l.unit_value ?? 0) - Number(l.discount ?? 0);
                  const incId = resolvePurchaseInc(purchaseTaxes, base, Number(l.impoconsumo));
                  // Sin impuesto equivalente, adaptPurchaseItems lo envía como mayor costo.
                  if (incId != null) ids.push(incId);
                }
                return ids;
              })(),
              // El tipo de ítem elegido en la revisión se conserva sin cambios.
              item_type: tipo,
            };
          })
        : resolvedJournal
            .filter((l) => Number(l.debit ?? 0) > 0 && !esCuentaFiscal(l.account_code))
            .map((l): Renglon => ({
              type: "Account",
              code: l.account_code,
              account_code: l.account_code,
              description: (l.account_name ?? `Cuenta ${l.account_code}`) as string,
              quantity: 1,
              price: Number(l.debit ?? 0),
              discount: 0,
              tax_ids: ivaTaxId != null ? [ivaTaxId] : [],
              item_type: "gasto",
            }));

      if (items.length === 0)
        throw new Error("La factura no tiene renglones de gasto/costo para enviar a Siigo.");

      // Casos especiales (IVA sobre base parcial, INC sin impuesto en Siigo, ajuste al peso):
      // se representan sin modificar ningún importe de la fuente.
      const lineaAjuste = resolvedJournal.find(
        (l) => /ajuste/i.test(String(l.account_name ?? "")) || l.account_code.startsWith("4295"),
      );
      // El ajuste al peso de una COMPRA va a una cuenta de gasto (5395… "Ajuste al peso"):
      // la 42958101 (ingreso) en un renglón de compra produce "documents_service" en Siigo.
      let cuentaAjuste: string | null =
        (lineaAjuste && !/^4/.test(lineaAjuste.account_code) ? lineaAjuste.account_code : null) ??
        cuentaAjustePesoCompra(accounts as never) ??
        "53958101";
      try {
        cuentaAjuste = cuentaDelRenglon(cuentaAjuste);
      } catch {
        /* se valida en Siigo */
      }
      const adaptacion = adaptPurchaseItems(
        items,
        (invoiceLines ?? []).map((l) => ({
          iva: ivaCapitalizado ? 0 : Number(l.iva ?? 0),
          impoconsumo: Number((l as { impoconsumo?: number }).impoconsumo ?? 0),
        })),
        purchaseTaxes,
        {
          subtotal: roundCOP(Number(inv.subtotal ?? 0) + ivaCapitalizado),
          iva: roundCOP(Number(inv.iva ?? 0) - ivaCapitalizado),
          impoconsumo: Number(inv.impoconsumo ?? 0),
          total: Number(inv.total ?? 0),
        },
        cuentaAjuste,
      );
      items.splice(0, items.length, ...adaptacion.items);
      // INC que solo viene en el encabezado: con "impoconsumo_al_gasto" se suma como mayor
      // costo en la cuenta del primer renglón (igual que el asiento de la herramienta).
      // INC que solo viene en el total del documento (sin discriminar por renglón): se envía
      // como mayor costo, en la cuenta del renglón de mayor valor (empresas con
      // "impoconsumo_al_gasto") o en la cuenta del INC del asiento (las demás).
      const renglonMayor = () =>
        items.reduce((a, b) =>
          Number(b.quantity || 1) * Number(b.price || 0) >
          Number(a.quantity || 1) * Number(a.price || 0)
            ? b
            : a,
        );
      const restoInc = roundCOP(Number(inv.impoconsumo ?? 0) - adaptacion.incAsCost);
      // Solo con renglones de la factura: si los ítems salen del asiento, ya incluyen INC y recargo.
      const conRenglones = (invoiceLines ?? []).length > 0;
      if (restoInc > 0 && items.length && conRenglones) {
        const ref = renglonMayor();
        const lineaInc = incAlGasto
          ? null
          : resolvedJournal.find(
              (l) =>
                Number(l.debit ?? 0) > 0 &&
                Math.abs(Number(l.debit ?? 0) - restoInc) <= 1 &&
                !esCuentaFiscal(l.account_code) &&
                !items.some((it) => it.account_code === l.account_code),
            );
        const cuentaInc = lineaInc ? cuentaDelRenglon(lineaInc.account_code) : ref.account_code;
        items.push({
          ...ref,
          type: "Account",
          code: cuentaInc,
          account_code: cuentaInc,
          quantity: 1,
          price: restoInc,
          discount: 0,
          tax_ids: [],
          description: incAlGasto
            ? `Impoconsumo al gasto · ${ref.description}`
            : "Impuesto al consumo del documento",
        });
        adaptacion.incAsCost = roundCOP(adaptacion.incAsCost + restoInc);
        adaptacion.notes.push(
          `INC del documento ${restoInc} enviado como mayor costo en ${cuentaInc}.`,
        );
      }
      // Recargo global del documento: mayor valor de lo facturado en la cuenta del renglón de
      // mayor valor (igual que el asiento de la herramienta). Si es de $1 o menos, ya lo cubre
      // el ajuste al peso.
      const recargoDocumento = roundCOP(Number(source?.surcharge ?? 0) / 100);
      let recargoEnviado = 0;
      if (recargoDocumento > 1 && items.length && conRenglones) {
        const ref = renglonMayor();
        items.push({
          ...ref,
          type: "Account",
          code: ref.account_code,
          quantity: 1,
          price: recargoDocumento,
          discount: 0,
          tax_ids: [],
          description: `Recargo del documento · ${ref.description}`,
        });
        recargoEnviado = recargoDocumento;
        adaptacion.notes.push(
          `Recargo del documento ${recargoDocumento} enviado en ${ref.account_code}.`,
        );
      }
      if (ivaCapitalizado) {
        const ref = items.find((it) => /^1[5-7]/.test(it.account_code)) ?? items[0]!;
        const cuentaActivo = cuentaDelRenglon(ref.account_code);
        items.push(capitalizedIvaRow(ref, cuentaActivo, ivaCapitalizado));
        renglonesSinRetencion.add(items.length - 1);
        adaptacion.notes.push(
          `IVA capitalizado ${ivaCapitalizado} enviado como renglón sin impuestos en ${cuentaActivo}.`,
        );
      }
      let redondeoProveedor = adaptacion.providerRounding;
      if (adaptacion.notes.length) console.log("[siigo][representacion]", adaptacion.notes);

      // La configuración del tipo de documento FC en Siigo manda sobre la configuración
      // contable local. Una empresa puede usar centros internamente, pero si este FC no
      // los admite Siigo responde document_settings y rechaza toda la compra.
      const usaCentros = documentInfo.costCenter || documentInfo.costCenterMandatory;
      // Se guarda en Configuración si el tipo FC permite o exige centro de costo (lectura de Siigo).
      const fcCcMode = documentInfo.costCenterMandatory
        ? "exige"
        : documentInfo.costCenter
          ? "permite"
          : "no";
      void supabase
        .from("company_parameters")
        .upsert(
          {
            company_id: inv.company_id,
            fc_cost_center_mode: fcCcMode,
            updated_at: new Date().toISOString(),
          },
          { onConflict: "company_id" },
        )
        .then(() => undefined);
      const centroEmpresa = usaCentros ? inv.cost_center : null;
      let costCenterId = centroEmpresa ? await siigoCostCenterId(centroEmpresa) : null;
      if (centroEmpresa && costCenterId == null) {
        throw new Error(
          `El centro de costo "${centroEmpresa}" no existe o no está activo en Siigo. Verifícalo antes de causar.`,
        );
      }
      if (documentInfo.costCenterMandatory && costCenterId == null) {
        throw new Error(
          "Siigo exige centro de costo para las facturas de compra de esta empresa. Selecciona un centro de costo válido en la factura antes de causar.",
        );
      }

      // FORMA DE PAGO: la elegida por el usuario en el borrador. Es un concepto
      // independiente de la cuenta por pagar (CxP) y nunca la modifica.
      const metodoFactura = siemprePorPagar
        ? "credito"
        : String((inv as { payment_method?: string | null }).payment_method ?? "").toLowerCase() ===
            "contado"
          ? "contado"
          : "credito";
      let formaSeleccionadaId = String(
        (inv as { payment_type_id?: string | null }).payment_type_id ?? "",
      ).trim();
      let formaSeleccionadaNombre =
        String((inv as { payment_type_name?: string | null }).payment_type_name ?? "").trim() ||
        null;
      if (siemprePorPagar) {
        // La forma elegida en el borrador solo se respeta si deja la compra por pagar; si
        // no (tarjeta, efectivo, banco, contado), se usa la forma a crédito de la empresa.
        const { esFormaPorPagar, formaPagoPorPagar } = await import("./compras-por-pagar");
        const { data: formasLocales } = await supabase
          .from("siigo_payment_types")
          .select("siigo_id, name, method, account_code, active, due_date_required")
          .eq("company_id", inv.company_id);
        const formas = (formasLocales ?? []) as Array<{
          siigo_id: string;
          name: string;
          method: string | null;
          account_code: string | null;
          active: boolean | null;
          due_date_required: boolean | null;
        }>;
        const elegida = formas.find((f) => f.siigo_id === formaSeleccionadaId);
        if (!elegida || !esFormaPorPagar(elegida)) {
          const r = formaPagoPorPagar(
            formas,
            String((inv as { payable_account?: string | null }).payable_account ?? ""),
          );
          if ("error" in r) throw new Error(`Compra por pagar: ${r.error}`);
          formaSeleccionadaId = r.id;
          formaSeleccionadaNombre = r.name;
        }
      }

      // Validación bloqueante: la forma de pago debe existir y estar activa en Siigo.
      let paymentId: number | null = null;
      let formaPago =
        formaSeleccionadaNombre ?? (metodoFactura === "contado" ? "contado" : "crédito");
      if (formaSeleccionadaId) {
        const { data: formaLocal } = await supabase
          .from("siigo_payment_types")
          .select("siigo_id, name, method, active")
          .eq("company_id", inv.company_id)
          .eq("siigo_id", formaSeleccionadaId)
          .maybeSingle();
        if (!formaLocal)
          throw new Error(
            "La factura no puede enviarse a Siigo porque la forma de pago seleccionada no está sincronizada. Sincroniza las formas de pago desde Integraciones.",
          );
        if (formaLocal.active === false)
          throw new Error(`La forma de pago "${formaLocal.name}" está inactiva en Siigo.`);
        if (!siemprePorPagar && (formaLocal.method === "contado" ? "contado" : "credito") !== metodoFactura)
          throw new Error(
            `El método de pago seleccionado no corresponde con la forma de pago "${formaLocal.name}".`,
          );
        paymentId = Number(formaSeleccionadaId);
        if (!Number.isFinite(paymentId))
          throw new Error(
            `La forma de pago "${formaLocal.name}" no tiene un identificador válido en Siigo.`,
          );
        formaPago = formaLocal.name;
      } else {
        paymentId = await siigoPurchasePaymentTypeId(formaPago);
      }

      // CUENTA POR PAGAR: es la cuenta de la obligación con el proveedor. No se
      // deduce de la forma de pago ni se reemplaza por la cuenta configurada en ella.
      const cuentaCxP = String(
        (inv as { payable_account?: string | null }).payable_account ?? "",
      ).trim();
      const lineaCxP = resolvedJournal.find(
        (l) => String(l.account_code ?? "").trim() === cuentaCxP && Number(l.credit ?? 0) > 0,
      );
      if (!cuentaCxP)
        throw new Error(
          "La factura no puede enviarse a Siigo porque falta completar la cuenta CxP. Selecciónala en Borradores.",
        );
      if (!lineaCxP)
        throw new Error(
          `La cuenta CxP ${cuentaCxP} no coincide con la contabilización de la factura. Vuelve a guardar el borrador para regenerar el comprobante.`,
        );
      if (
        metodoFactura === "credito" &&
        !siemprePorPagar &&
        !String(inv.due_date ?? "").trim() &&
        !String(inv.payment_form ?? "").trim()
      )
        throw new Error(
          "La factura es a crédito y no tiene fecha de vencimiento válida. Revisa el vencimiento antes de causar en Siigo.",
        );

      const retencionesPorTipo = [
        {
          kind: "retefuente",
          label: "Retefuente",
          amount: Number(inv.retefuente ?? 0),
          accountPrefix: "2365",
          // Se envía con el ID REAL del impuesto en Siigo (nunca la cuenta PUC 2365xx).
          enviarEnRetentions: true,
        },
        {
          kind: "reteiva",
          label: "ReteIVA",
          amount: Number(inv.reteiva ?? 0),
          accountPrefix: "2367",
          enviarEnRetentions: true,
        },
        {
          kind: "reteica",
          label: "ReteICA",
          amount: Number(inv.reteica ?? 0),
          accountPrefix: "2368",
          enviarEnRetentions: true,
        },
      ].filter((retention) => retention.amount > 0);
      // Retenciones declaradas en el encabezado de la factura (fuente inicial).
      const retencionesEncabezado: Array<{ kind: string; label: string; value: number }> =
        retencionesPorTipo.map((r) => ({ kind: r.kind, label: r.label, value: r.amount }));
      // Total de retenciones y neto: SIEMPRE por la función única. Se recalcula más
      // abajo cuando las retenciones se resuelven renglón por renglón.
      let netoDocumento = calculateNetPayable({ subtotal: 0, retenciones: retencionesEncabezado });
      let retenciones = netoDocumento.totalRetenciones;

      // Pesos colombianos: valores enteros en toda la conciliación con Siigo.
      const r2 = roundCOP;
      // Subtotal e IVA: se prefieren los valores de la factura y, si vienen en 0,
      // se recalculan desde los renglones que se envían a Siigo.
      const subtotalItems = items.reduce(
        (acc, it) =>
          acc + Number(it.quantity || 1) * Number(it.price || 0) - Number(it.discount || 0),
        0,
      );
      const ivaLineas = (invoiceLines ?? []).reduce((acc, l) => acc + Number(l.iva ?? 0), 0);
      // Subtotal en Siigo = subtotal de la fuente + INC enviado como costo + ajuste al peso.
      const subtotal =
        Number(inv.subtotal ?? 0) > 0
          ? r2(
              Number(inv.subtotal) +
                adaptacion.incAsCost +
                adaptacion.adjustment +
                ivaCapitalizado +
                recargoEnviado,
            )
          : r2(subtotalItems);
      let iva = r2(Number(inv.iva) - ivaCapitalizado);
      // El total de la compra permanece bruto. Siigo exige que payments concilie
      // contra ese total y contabiliza las retenciones enviadas por separado.
      // Impoconsumo: igual que subtotal e IVA, manda el valor del encabezado de la
      // factura y solo si viene en 0 se recalcula desde los renglones. Antes se leía
      // únicamente de los renglones y, cuando el impuesto estaba en el encabezado, el
      // total quedaba por debajo del asiento y la validación de cuadre bloqueaba la causación.
      const impoconsumoLineas = r2(
        (invoiceLines ?? []).reduce(
          (acc, l) => acc + Number((l as unknown as { impoconsumo?: number }).impoconsumo ?? 0),
          0,
        ),
      );
      const impoconsumo = r2(Number(inv.impoconsumo ?? 0) - adaptacion.incAsCost);
      // Centavos por la precisión de Siigo (2 decimales por renglón): cantidad 1 por el
      // valor exacto y, si aún no cuadra, renglones de la misma cuenta agrupados. La
      // agrupación no se usa si hay Retefuente ni renglones excluidos de retención,
      // porque la retención se ubica por renglón (p. ej. solo sobre el AIU).
      const permitirAjustePrecision =
        renglonesSinRetencion.size === 0 && !(Number(inv.retefuente ?? 0) > 0);
      const precision = ajustarPrecisionRenglones(
        items,
        purchaseTaxes,
        { subtotal, iva, impoconsumo },
        { permitirFusion: permitirAjustePrecision },
      );
      if (precision.notas.length) {
        items.splice(0, items.length, ...precision.items);
        adaptacion.notes.push(...precision.notas);
        console.log("[siigo][precision]", precision.notas);
      }

      // IVA que Siigo calcula renglón por renglón y que no se puede reproducir con los ajustes de precisión
      // (el proveedor redondeó distinto): se envía el IVA de Siigo, SIN renglón de ajuste al peso, y la
      // diferencia (hasta $5) queda registrada como redondeo del proveedor, pendiente al pago.
      let diagnosticoRedondeoIva = "";
      {
        const ivaSiigo = ivaSiigoCentavos(items as never, purchaseTaxes);
        const dIva = toCents(iva) - ivaSiigo;
        const erroresConIvaSiigo =
          dIva !== 0 && Math.abs(dIva) <= 500
            ? purchasePayloadErrors(items as never, purchaseTaxes, {
                subtotal,
                iva: ivaSiigo / 100,
                impoconsumo,
              })
            : ["fuera del tope de $5"];
        if (dIva !== 0 && erroresConIvaSiigo.length > 0)
          diagnosticoRedondeoIva = `Redondeo de IVA no aplicado (diferencia ${dIva / 100}): ${erroresConIvaSiigo.join(" | ")}`;
        if (dIva !== 0 && erroresConIvaSiigo.length === 0) {
          redondeoProveedor = r2(redondeoProveedor + dIva / 100);
          iva = r2(ivaSiigo / 100);
          adaptacion.notes.push(
            `IVA de Siigo ${iva} (el proveedor facturó ${r2(iva + dIva / 100)}): la diferencia de ${r2(dIva / 100)} queda como redondeo pendiente al pago.`,
          );
          console.log("[siigo][redondeo-iva]", { iva, dIva });
        }
      }

      const totalesSiigo = calculateSiigoPurchaseTotals({
        subtotal,
        taxes: iva + impoconsumo,
        retentions: retenciones,
      });
      // Con diferencia de redondeo del proveedor, Siigo recibe el total calculado de las líneas.
      const totalFactura = roundCOP(Number(inv.total) - redondeoProveedor);
      if (toCents(totalFactura) !== toCents(totalesSiigo.totalFactura))
        throw new Error(
          "Diferencia con la fuente: Siigo recalcularía el total. No se envió la factura.",
        );
      let netoAPagar = totalesSiigo.netoAPagar;

      if (totalFactura <= 0) {
        throw new Error(
          "El total calculado de la factura es 0. Revisa los valores de los renglones (cantidad y valor unitario) antes de causar en Siigo.",
        );
      }
      if (paymentId == null) {
        throw new Error(
          "No fue posible obtener la forma de pago de compras desde Siigo. Sincroniza la conexión e intenta nuevamente.",
        );
      }

      // Retenciones: resolver siempre el ID real configurado en Siigo. La cuenta
      // contable del asiento se usa como criterio de selección, pero no se modifica.
      const retencionesSiigo: Array<{
        id: number | string;
        value: number;
        tipo: string;
        kind: string;
      }> = [];
      const retencionesTrace: Array<{
        tipo: string;
        cuenta: string;
        tarifa: number;
        valor: number;
        siigo_id: string | null;
        nombre: string | null;
      }> = [];
      // Un ID de impuesto de Siigo es numérico; una cuenta PUC (2365xx, 2367xx…) nunca lo es.
      const esIdSiigoValido = (value: unknown, accountCode: string) => {
        const id = String(value ?? "").trim();
        if (!id || !/^\d+$/.test(id)) return false;
        if (id === accountCode) return false;
        if (id.length >= 6 && /^23/.test(id)) return false;
        return true;
      };
      // Retenciones elegidas por ID en los renglones: se usa ese registro exacto.
      const retencionesPorTaxId = new Map<
        string,
        {
          siigoId: string;
          nombre: string;
          kind: string;
          cuenta: string;
          tarifa: number;
          valor: number;
        }
      >();
      for (const l of lineasImpuesto ?? []) {
        if (!(Number(l.retention ?? 0) > 0) || !l.ret_tax_id) continue;
        const registro = impuestoPorId.get(l.ret_tax_id);
        const siigoId = siigoIdDelImpuesto(l.ret_tax_id, l.ret_siigo_id);
        const nombre = l.ret_siigo_name ?? l.ret_tax_name ?? registro?.name ?? "Retención";
        if (!siigoId) {
          throw new Error(
            `La retención "${nombre}" no tiene su identificador de Siigo. Sincroniza los impuestos desde Integraciones.`,
          );
        }
        const prev = retencionesPorTaxId.get(l.ret_tax_id);
        retencionesPorTaxId.set(l.ret_tax_id, {
          siigoId,
          nombre,
          kind: String(l.ret_tax_kind ?? registro?.kind ?? "retefuente"),
          cuenta: String(l.ret_operational_account ?? registro?.account_code ?? ""),
          tarifa: Number(l.ret_tax_rate ?? registro?.rate ?? 0),
          valor: (prev?.valor ?? 0) + Number(l.retention ?? 0),
        });
      }
      const retencionesSeleccionadasCandidatas = [...retencionesPorTaxId.values()];
      // El panel de revisión guarda las retenciones múltiples en el encabezado y
      // reconstruye el asiento. invoice_lines conserva una sola selección histórica
      // por renglón, por lo que no puede representar simultáneamente Retefuente,
      // ReteIVA y ReteICA. Solo se reutilizan esas selecciones si sus valores todavía
      // coinciden por tipo con el encabezado actual; de lo contrario se resuelven de
      // nuevo desde las retenciones vigentes de la factura.
      const kindsRetencion = new Set([
        ...retencionesPorTipo.map((r) => r.kind),
        ...retencionesSeleccionadasCandidatas.map((r) => r.kind),
      ]);
      const seleccionesCoincidenConEncabezado =
        retencionesSeleccionadasCandidatas.length > 0 &&
        [...kindsRetencion].every((kind) => {
          const encabezado = retencionesPorTipo
            .filter((r) => r.kind === kind)
            .reduce((sum, r) => sum + r.amount, 0);
          const renglones = retencionesSeleccionadasCandidatas
            .filter((r) => r.kind === kind)
            .reduce((sum, r) => sum + r.valor, 0);
          return Math.abs(roundCOP(encabezado - renglones)) < 0.005;
        });
      const retencionesSeleccionadas = seleccionesCoincidenConEncabezado
        ? retencionesSeleccionadasCandidatas
        : [];
      if (retencionesSeleccionadasCandidatas.length > 0 && !seleccionesCoincidenConEncabezado) {
        console.warn(
          "[siigo][retenciones] Se ignoraron selecciones antiguas de renglón; se usa el encabezado actualizado.",
          {
            encabezado: retencionesPorTipo.map((r) => ({ kind: r.kind, value: r.amount })),
            renglones: retencionesSeleccionadasCandidatas.map((r) => ({
              kind: r.kind,
              value: r.valor,
            })),
          },
        );
      }
      for (const r of retencionesSeleccionadas) {
        retencionesSiigo.push({ id: r.siigoId, value: r.valor, tipo: r.nombre, kind: r.kind });
        retencionesTrace.push({
          tipo: r.nombre,
          cuenta: r.cuenta,
          tarifa: r.tarifa,
          valor: r.valor,
          siigo_id: r.siigoId,
          nombre: r.nombre,
        });
      }
      const retencionesAEnviar =
        retencionesSeleccionadas.length > 0
          ? []
          : retencionesPorTipo.filter((r) => r.enviarEnRetentions);
      if (retencionesAEnviar.length > 0) {
        // Reglas tributarias configuradas por empresa: la tarifa oficial sale de aquí,
        // nunca se infiere desde el valor monetario redondeado de la retención.
        const { data: reglasRetencion } = await supabase
          .from("tax_rates")
          .select("kind, name, rate, active, siigo_id, siigo_name, account_code")
          .eq("company_id", inv.company_id)
          .eq("active", true);
        let allTaxes: SiigoTax[] = [];
        let taxesCargados = false;
        const cargarTaxes = async () => {
          if (taxesCargados) return allTaxes;
          const response = await siigoGetCatalogo<SiigoTax[] | { results?: SiigoTax[] }>(
            "/v1/taxes",
          );
          allTaxes = (Array.isArray(response) ? response : (response.results ?? [])).filter(
            (tax) => tax.active !== false && tax.id != null,
          );
          taxesCargados = true;
          return allTaxes;
        };
        const normalize = (value: string) =>
          value
            .toLowerCase()
            .normalize("NFD")
            .replace(/[\u0300-\u036f]/g, "");
        const readTaxCode = (tax: SiigoTax) => {
          for (const value of [tax.account, tax.accounting_account, tax.account_code]) {
            if (value == null) continue;
            const code = typeof value === "object" ? value.code : value;
            if (code != null && String(code).trim()) return String(code).trim();
          }
          return "";
        };

        for (const retention of retencionesAEnviar) {
          const journalLine = resolvedJournal.find(
            (line) =>
              Number(line.credit ?? 0) > 0 && line.account_code.startsWith(retention.accountPrefix),
          );
          const accountCode = journalLine?.account_code ?? retention.accountPrefix;
          const base = retention.kind === "reteiva" ? iva : subtotal;
          // Sólo se usa como criterio de desempate entre reglas configuradas.
          const tarifaAproximada = base > 0 ? (retention.amount / base) * 100 : 0;
          const kindPattern =
            retention.kind === "reteiva"
              ? /rete\s*iva|retencion.*iva/
              : retention.kind === "reteica"
                ? /rete\s*ica|retencion.*ica/
                : /rete\s*fuente|retencion.*fuente|renta/;
          const reglasDelTipo = (reglasRetencion ?? []).filter(
            (r) =>
              kindPattern.test(normalize(`${r.kind ?? ""} ${r.name ?? ""}`)) &&
              Number(r.rate ?? 0) > 0,
          );
          const reglasMismaCuenta = reglasDelTipo.filter(
            (r) => (r.account_code ?? "") === accountCode,
          );
          const universoReglas = reglasMismaCuenta.length > 0 ? reglasMismaCuenta : reglasDelTipo;
          // Regla cuya tarifa configurada explica el valor calculado (tolerancia de redondeo).
          const regla =
            universoReglas
              .slice()
              .sort(
                (a, b) =>
                  Math.abs(Number(a.rate ?? 0) - tarifaAproximada) -
                  Math.abs(Number(b.rate ?? 0) - tarifaAproximada),
              )[0] ?? null;
          // Tarifa OFICIAL configurada (ej. 2.5), no la derivada del monto redondeado.
          const configuredRate = regla ? Number(regla.rate) : 0;

          // 1) ID real de Siigo ya vinculado a la regla de esta empresa.
          if (regla?.siigo_id && esIdSiigoValido(regla.siigo_id, accountCode)) {
            console.log("[siigo][retencion] ID desde regla local:", {
              tipo: retention.label,
              cuenta: accountCode,
              tarifa_configurada: configuredRate,
              valor: retention.amount,
              siigo_id: regla.siigo_id,
              nombre: regla.siigo_name ?? regla.name,
            });
            if (!retencionesSiigo.some((r) => String(r.id) === String(regla.siigo_id)))
              retencionesSiigo.push({
                id: regla.siigo_id,
                value: retention.amount,
                tipo: retention.label,
                kind: retention.kind,
              });
            retencionesTrace.push({
              tipo: retention.label,
              cuenta: accountCode,
              tarifa: configuredRate,
              valor: retention.amount,
              siigo_id: String(regla.siigo_id),
              nombre: regla.siigo_name ?? regla.name ?? null,
            });
            continue;
          }

          const taxes = await cargarTaxes();
          const typePattern =
            retention.kind === "reteiva"
              ? /rete\s*iva|retencion.*iva|withholding.*iva/
              : retention.kind === "reteica"
                ? /rete\s*ica|retencion.*ica|withholding.*ica/
                : /rete\s*fuente|retencion.*fuente|withholding|renta/;
          const candidates = taxes.filter((tax) =>
            typePattern.test(normalize(`${tax.type ?? ""} ${tax.name ?? ""}`)),
          );
          // 2) Búsqueda en Siigo por la TARIFA CONFIGURADA (no la inferida).
          const mismaTarifa = (candidate: SiigoTax) =>
            configuredRate > 0 &&
            Math.abs(Number(candidate.percentage ?? 0) - configuredRate) < 0.01;
          const tax =
            candidates.find(
              (candidate) => mismaTarifa(candidate) && readTaxCode(candidate) === accountCode,
            ) ??
            candidates.find(mismaTarifa) ??
            candidates.find((candidate) => readTaxCode(candidate) === accountCode) ??
            (configuredRate > 0
              ? undefined
              : candidates.find((candidate) =>
                  readTaxCode(candidate).startsWith(retention.accountPrefix),
                ));
          if (tax?.id == null || !esIdSiigoValido(tax.id, accountCode)) {
            throw new Error(
              `No se encontró un impuesto de ${retention.label} válido en Siigo para esta tarifa` +
                (configuredRate > 0 ? ` (${configuredRate}%)` : "") +
                `. Sincroniza los impuestos de esta empresa desde Integraciones.`,
            );
          }
          console.log("[siigo][retencion] ID desde /v1/taxes:", {
            tipo: retention.label,
            cuenta: accountCode,
            tarifa_configurada: configuredRate,
            valor: retention.amount,
            siigo_id: tax.id,
            nombre: tax.name,
          });
          // Se vincula el ID real a la regla de ESTA empresa para próximas causaciones.
          if (regla) {
            await supabase
              .from("tax_rates")
              .update({
                siigo_id: String(tax.id),
                siigo_name: tax.name ?? null,
                siigo_code: String(tax.id),
                siigo_synced_at: new Date().toISOString(),
              })
              .eq("company_id", inv.company_id)
              .eq("kind", regla.kind)
              .eq("name", regla.name);
          }
          if (!retencionesSiigo.some((r) => String(r.id) === String(tax.id)))
            retencionesSiigo.push({
              id: tax.id,
              value: retention.amount,
              tipo: retention.label,
              kind: retention.kind,
            });
          retencionesTrace.push({
            tipo: retention.label,
            cuenta: accountCode,
            tarifa: configuredRate || Number(tax.percentage ?? 0),
            valor: retention.amount,
            siigo_id: String(tax.id),
            nombre: tax.name ?? null,
          });
        }
      }

      // Retenciones que sólo son contables (Retefuente): quedan en el asiento y en el
      // neto al proveedor, pero NO viajan en retentions[] ni usan la cuenta PUC como ID.
      for (const retention of retencionesPorTipo.filter((r) => !r.enviarEnRetentions)) {
        const journalLine = resolvedJournal.find(
          (line) =>
            Number(line.credit ?? 0) > 0 && line.account_code.startsWith(retention.accountPrefix),
        );
        const accountCode = journalLine?.account_code ?? retention.accountPrefix;
        console.log("[siigo][retencion] Sólo contable (no va en retentions[]):", {
          tipo: retention.label,
          cuenta: accountCode,
          valor: retention.amount,
        });
        retencionesTrace.push({
          tipo: retention.label,
          cuenta: accountCode,
          tarifa: 0,
          valor: retention.amount,
          siigo_id: null,
          nombre: null,
        });
      }

      const esCredito = metodoFactura === "credito";

      // Validación bloqueante: toda retención con valor debe tener su ID real de Siigo.
      if (retencionesPorTipo.length > 0) {
        const sinId = retencionesTrace.filter((r) => !r.siigo_id);
        if (sinId.length > 0 || retencionesSiigo.length === 0) {
          throw new Error(
            "No se encontró un impuesto de Retefuente válido en Siigo para esta tarifa. Sincroniza los impuestos de esta empresa desde Integraciones.",
          );
        }
      }

      // Validación final contra /v1/taxes: cada ID enviado debe existir, estar activo
      // y corresponder al tipo de retención esperado. CUENTA CONTABLE ≠ ID DE IMPUESTO.
      // Además se guarda el PORCENTAJE oficial de Siigo: es el que Siigo usa para
      // recalcular la retención del documento y, por lo tanto, el conciliable de payments.
      const porcentajePorTaxId = new Map<string, number>();
      if (retencionesSiigo.length > 0) {
        const respTaxes = await siigoGetCatalogo<SiigoTax[] | { results?: SiigoTax[] }>(
          "/v1/taxes",
        );
        const listaTaxes = (
          Array.isArray(respTaxes) ? respTaxes : (respTaxes.results ?? [])
        ).filter((t) => t.id != null);
        const normTax = (v: string) =>
          v
            .toLowerCase()
            .normalize("NFD")
            .replace(/[\u0300-\u036f]/g, "");
        for (const r of retencionesSiigo) {
          const tax = listaTaxes.find((t) => String(t.id) === String(r.id));
          const patron =
            r.kind === "reteiva"
              ? /rete\s*iva|retencion.*iva|withholding.*iva/
              : r.kind === "reteica"
                ? /rete\s*ica|retencion.*ica|withholding.*ica/
                : /rete\s*fuente|retencion.*fuente|withholding|renta/;
          const tipoOk = tax ? patron.test(normTax(`${tax.type ?? ""} ${tax.name ?? ""}`)) : false;
          if (!tax || tax.active === false || !tipoOk) {
            console.error("[siigo][retencion] ID inválido en /v1/taxes:", {
              tipo: r.tipo,
              id_enviado: r.id,
              encontrado: tax ?? null,
            });
            throw new Error(
              `El impuesto de ${r.tipo} seleccionado no está correctamente configurado en Siigo. Sincroniza nuevamente los impuestos.`,
            );
          }
          porcentajePorTaxId.set(String(r.id), Number(tax.percentage ?? 0));
        }
      }
      // FUENTE ÚNICA DE VERDAD DE LAS RETENCIONES DEL DOCUMENTO.
      // Si la factura resolvió sus retenciones renglón por renglón (por ID de impuesto),
      // esas son las retenciones reales; si no, las del encabezado. En ambos casos el
      // total y el neto salen de la misma función, para cualquier combinación de tipos.
      const retencionesDelDocumento: Array<{ kind: string; label: string; value: number }> =
        retencionesSeleccionadas.length > 0
          ? retencionesSeleccionadas.map((r) => ({ kind: r.kind, label: r.nombre, value: r.valor }))
          : retencionesEncabezado;
      netoDocumento = calculateNetPayable({
        subtotal,
        taxes: iva + impoconsumo,
        retenciones: retencionesDelDocumento,
      });
      retenciones = netoDocumento.totalRetenciones;
      netoAPagar = netoDocumento.netoAPagar;

      console.log("[siigo][retenciones] Diagnóstico:", {
        empresa: inv.company_id,
        factura: [inv.prefix, inv.number].filter(Boolean).join("-"),
        subtotal,
        iva,
        retenciones: retencionesTrace.map((r) => ({
          tipo: r.tipo,
          tarifa: r.tarifa,
          cuenta_contable: r.cuenta,
          siigo_tax_id: r.siigo_id,
          valor: r.valor,
        })),
        total_antes_de_retencion: totalFactura,
        total_despues_de_retencion: netoAPagar,
      });
      // Fecha base = SIEMPRE la fecha real de la factura, nunca la de creación del registro.
      const vencimiento = vencimientoDeFactura({
        issueDate: inv.issue_date,
        dueDate: inv.due_date,
        paymentForm: inv.payment_form,
      });
      const fechaDoc = vencimiento.issueDate;
      // Contado: vence el mismo día de la factura. Crédito: fecha factura + días de crédito.
      const dueDate = esCredito ? vencimiento.dueDate : fechaDoc;
      const diasCredito = esCredito ? vencimiento.dias : 0;
      // La API de esta cuenta rechaza Retefuente en retentions[] y la acepta como
      // impuesto de renglón; en esa estructura payments concilia contra el neto.
      const sumaRetencionesEnviadas = r2(retencionesSiigo.reduce((acc, r) => acc + r.value, 0));
      // Siigo NO usa el valor de retención que enviamos para conciliar: recalcula cada
      // retención con su porcentaje oficial. Las retenciones de renglón (Retefuente en
      // items[].taxes) las calcula y redondea RENGLÓN POR RENGLÓN; calcularlas sobre el
      // subtotal agregado producía diferencias de centavos → invalid_total_payments.
      const basesRenglones = items.map((it) => ({
        base: Number(it.quantity || 1) * Number(it.price || 0) - Number(it.discount || 0),
      }));
      // Retefuente solo en los renglones cuya base reproduce el valor de la fuente (p. ej. AIU).
      const renglonesPorRetencion = new Map<string, Set<number>>();
      const retencionesRecalculadas = retencionesSiigo.map((r) => {
        const pct = porcentajePorTaxId.get(String(r.id)) ?? 0;
        const enRenglon = r.kind === "retefuente";
        if (enRenglon) {
          const filas = retentionRowsExcluding(
            basesRenglones.map((b) => b.base),
            pct,
            r.value,
            renglonesSinRetencion,
            items.map((it) => it.description),
          );
          renglonesPorRetencion.set(String(r.id), new Set(filas));
        }
        const renglonesRet = enRenglon
          ? basesRenglones.filter((_, i) => renglonesPorRetencion.get(String(r.id))?.has(i))
          : basesRenglones.filter((_, i) => !renglonesSinRetencion.has(i));
        const base = r.kind === "reteiva" ? iva : subtotal;
        const calculado = retencionCalculadaPorSiigo({
          retencion: { ...r, porcentaje: pct, enRenglon },
          renglones: renglonesRet,
          subtotal,
          iva,
        });
        return { ...r, porcentaje: pct, base, enRenglon, valor_siigo: calculado };
      });
      const valorSiigoPorTaxId = new Map(
        retencionesRecalculadas.map((r) => [String(r.id), r.valor_siigo]),
      );
      const sumaRetencionesSiigo = r2(
        retencionesRecalculadas.reduce((acc, r) => acc + r.valor_siigo, 0),
      );
      // Retenciones: Siigo las recalcula con su porcentaje. Diferencia de redondeo de hasta
      // $1 → se usa el valor de Siigo (se informa); más de $1 → se bloquea con el detalle.
      const difRetenciones = toCents(sumaRetencionesSiigo) - toCents(retenciones);
      const detalleRetenciones = retencionesRecalculadas
        .map(
          (r) =>
            `${r.kind} ${r.value} → Siigo ${r.valor_siigo} (${r.porcentaje}${r.kind === "reteica" && Number(r.porcentaje) >= 2 ? " x mil" : " %"})`,
        )
        .join("; ");
      if (Math.abs(difRetenciones) > 100)
        throw new Error(
          `Diferencia con la fuente: Siigo recalcularía las retenciones (${detalleRetenciones}). Revise la tarifa del impuesto en Administración → Retenciones y en Siigo. No se envió la factura.`,
        );
      const retencionesVerificacion = difRetenciones === 0 ? retenciones : sumaRetencionesSiigo;
      if (difRetenciones !== 0)
        adaptacion.notes.push(
          `Retenciones con diferencia de redondeo de ${difRetenciones / 100} frente a Siigo (${detalleRetenciones}); se usa el valor de Siigo.`,
        );
      // Conciliable exacto que espera Siigo. El total de la factura y el asiento NO cambian.
      const conciliableSiigo = r2(totalFactura - sumaRetencionesSiigo);
      const payments = [{ id: paymentId, value: conciliableSiigo, due_date: dueDate }];
      const sumaPagos = r2(payments.reduce((acc, p) => acc + p.value, 0));
      const totalesValidados = calculateSiigoPurchaseTotals({
        subtotal,
        taxes: iva + impoconsumo,
        retentions: sumaRetencionesSiigo,
        payments: sumaPagos,
      });
      const diferencia = totalesValidados.diferencia;
      if (Math.abs(diferencia) !== 0) {
        console.log("[siigo][causacion] ⚠ Payments no coincide con el total conciliable de Siigo");
        console.log(
          "[siigo][causacion] Suma de payments:",
          sumaPagos,
          "Conciliable Siigo:",
          conciliableSiigo,
        );
        throw new Error(
          `La suma de los pagos (${sumaPagos}) no coincide con el total conciliable (${conciliableSiigo}).`,
        );
      }

      console.log("[siigo][payments] Diagnóstico:", {
        totalFactura,
        totalRetencionesContables: retenciones,
        totalRetencionesSiigo: sumaRetencionesSiigo,
        netoAPagarContable: netoAPagar,
        paymentType: formaPago,
        paymentId,
        paymentValue: conciliableSiigo,
        dueDate,
        fechaFactura: fechaDoc,
        detalleRetenciones: retencionesRecalculadas.map((r) => ({
          tipo: r.tipo,
          id: r.id,
          porcentaje: r.porcentaje,
          base: r.base,
          valor_reportado: r.value,
          valor_siigo: r.valor_siigo,
        })),
      });

      console.log("[siigo][causacion] Diagnóstico previo:", {
        subtotal,
        IVA: iva,
        total_compra: totalFactura,
        total_retenciones: retenciones,
        neto_a_pagar: netoAPagar,
        valor_payments: sumaPagos,
        diferencia,
        retenciones_siigo: retencionesSiigo,
      });
      console.log("[siigo][causacion] Payments enviados:", JSON.stringify(payments, null, 2));

      const providerNit = String(inv.provider_nit);
      // Retefuente usa el ID real validado en /v1/taxes dentro de items[].taxes.
      // ReteIVA/ReteICA conservan el arreglo documental cuando estén presentes.
      const retencionesEnItem = retencionesSiigo.filter((r) => r.kind === "retefuente");
      const retencionesEnDocumento = retencionesSiigo.filter((r) => r.kind !== "retefuente");
      const itemsConRetencion = items.map((item, index) => ({
        ...item,
        tax_ids: [
          ...item.tax_ids,
          ...retencionesEnItem
            .filter(
              (retention) =>
                renglonesPorRetencion.get(String(retention.id))?.has(index) ??
                !renglonesSinRetencion.has(index),
            )
            .map((retention) => retention.id)
            .filter((id) => !item.tax_ids.some((taxId) => String(taxId) === String(id))),
        ],
      }));
      const totalDocumentoSiigo = totalFactura;
      // Renglones que se envían (con el ajuste al peso, si hace falta) e IVA esperado en la verificación.
      let itemsEnvio = itemsConRetencion;
      let ivaVerificacion = iva;

      // Validaciones obligatorias previas al POST.
      const totalEsperado = r2(subtotal + iva + impoconsumo);
      if (Math.abs(r2(totalFactura - totalEsperado)) !== 0) {
        throw new Error(
          `El total de la factura (${totalFactura}) no corresponde a Subtotal + IVA (${totalEsperado}).`,
        );
      }
      if (Math.abs(r2(netoAPagar - (totalFactura - retenciones))) !== 0) {
        throw new Error(
          `El neto a pagar (${netoAPagar}) no corresponde a Total factura − Retenciones (${r2(totalFactura - retenciones)}).`,
        );
      }
      const totalDebitos = r2(resolvedJournal.reduce((acc, l) => acc + Number(l.debit ?? 0), 0));
      const totalCreditos = r2(resolvedJournal.reduce((acc, l) => acc + Number(l.credit ?? 0), 0));
      if (Math.abs(r2(totalDebitos - totalCreditos)) !== 0) {
        throw new Error(
          `El asiento contable no está cuadrado: débitos ${totalDebitos} vs créditos ${totalCreditos}.`,
        );
      }
      console.log("[siigo][validacion] Subtotal:", subtotal);
      console.log("[siigo][validacion] IVA:", iva);
      console.log("[siigo][validacion] Total factura:", totalFactura);
      console.log("[siigo][validacion] Retenciones:", retenciones);
      console.log("[siigo][validacion] Neto proveedor:", netoAPagar);
      console.log("[siigo][validacion] Débitos:", totalDebitos, "Créditos:", totalCreditos);

      // VALIDACIÓN BLOQUEANTE DE FORMA DE PAGO Y CUENTA POR PAGAR.
      // VALOR CXP = NETO A PAGAR = TOTAL FACTURA − TODAS LAS RETENCIONES.
      // La diferencia de redondeo del proveedor queda pendiente al pago (no altera el asiento).
      const valorCxP = r2(
        resolvedJournal
          .filter((l) => Number(l.credit ?? 0) > 0 && isPayableCode(l.account_code))
          .reduce((acc, l) => acc + Number(l.credit ?? 0), 0) - redondeoProveedor,
      );
      // VALIDACIÓN DE CUADRE UNIVERSAL: aplica a toda factura (con o sin retenciones,
      // individual o masiva). Si hay diferencia, la factura NO se envía a Siigo.
      const cuadre = validarCuadreNeto({ neto: netoDocumento, valorCxP });
      if (!cuadre.ok)
        throw new Error(cuadre.mensaje ?? "Error de validación antes de enviar a Siigo");
      const validacionPago: ValidacionPago = validarFormaPago({
        subtotal,
        iva,
        otrosImpuestos: impoconsumo,
        totalRetenciones: retenciones,
        valorCxP,
        valorPago: conciliableSiigo,
        formaPago,
        fechaFactura: fechaDoc,
        vencimiento: dueDate,
        diasCredito,
      });
      console.log("[siigo][forma-pago] Validación previa:", validacionPago);
      if (!validacionPago.ok)
        throw new Error(validacionPago.mensaje ?? "Forma de pago inconsistente.");

      for (const r of retencionesSiigo) {
        console.log("SIIGO TAX ID RETEFUENTE:", r.id);
        console.log(
          "CUENTA CONTABLE RETEFUENTE:",
          retencionesTrace.find((t) => t.tipo === r.tipo)?.cuenta ?? null,
        );
        console.log("VALOR RETEFUENTE:", r.value);
      }
      console.log("PAYMENT:", conciliableSiigo);
      const construirPayload = (
        totalDocumento: number,
        valorPago: number = conciliableSiigo,
        valorPagoExacto = false,
        variante: { items?: typeof itemsConRetencion; sinRetenciones?: boolean } = {},
      ) =>
        buildSiigoPurchasePayload({
          documentId,
          documentNumber,
          date: fechaDoc,
          providerNit,
          invoicePrefix: inv.prefix,
          invoiceNumber: inv.number,
          observations: `Factura ${[inv.prefix, inv.number].filter(Boolean).join("-")} · ${
            inv.provider_name ?? ""
          } ${inv.notes ?? ""}`.trim(),
          costCenterId,
          items: variante.items ?? itemsEnvio,
          paymentId,
          purchaseTotal: totalDocumento,
          paymentValue: valorPago,
          paymentValueExact: valorPagoExacto,
          paymentDueDate: dueDate,
          // Se envía el valor que Siigo calcula con su porcentaje oficial: si enviamos
          // otro, Siigo concilia con el suyo y rechaza la forma de pago.
          retentions: variante.sinRetenciones
            ? []
            : retencionesEnDocumento.map((r) => ({
                id: r.id,
                value: valorSiigoPorTaxId.get(String(r.id)) ?? r.value,
              })),
        });
      let forecastErrors = purchasePayloadErrors(itemsConRetencion, purchaseTaxes, {
        subtotal,
        iva,
        impoconsumo,
      });
      if (forecastErrors.length) {
        // Redondeo del proveedor de hasta $1: renglón de ajuste al peso, como en Siigo.
        const aj = ajusteAlPesoSiigo(
          itemsConRetencion,
          purchaseTaxes,
          { subtotal, iva, impoconsumo },
          cuentaAjuste,
        );
        if (aj) {
          itemsEnvio = aj.items;
          ivaVerificacion = aj.ivaSiigo;
          adaptacion.notes.push(aj.nota);
          forecastErrors = purchasePayloadErrors(itemsEnvio, purchaseTaxes, {
            subtotal: aj.subtotalSiigo,
            iva: aj.ivaSiigo,
            impoconsumo,
          });
        }
      }
      if (forecastErrors.length) {
        const motivo = motivoSinAjuste(
          itemsConRetencion,
          purchaseTaxes,
          { subtotal, iva, impoconsumo },
          permitirAjustePrecision,
        );
        throw new Error(
          [
            ...forecastErrors,
            ...(motivo ? [motivo] : []),
            ...(diagnosticoRedondeoIva ? [diagnosticoRedondeoIva] : []),
            `Renglones enviados (cantidad × valor unitario − descuento): ${itemsConRetencion
              .map((it) => `${it.quantity}×${it.price}${Number(it.discount) ? `−${it.discount}` : ""}`)
              .join(" | ")}`,
          ].join("\n"),
        );
      }
      const payload = construirPayload(totalDocumentoSiigo);
      siigoAttemptTrace = {
        ...siigoAttemptTrace,
        resultado: "listo_para_enviar",
        siigo_request: payload,
        impuesto_siigo: retencionesTrace.map((r) => ({
          id: r.siigo_id,
          nombre: r.nombre,
          porcentaje: r.tarifa,
          cuenta_contable_local: r.cuenta,
          valor: r.valor,
        })),
        medio_pago_siigo: { id: paymentId, valor: conciliableSiigo },
        forma_pago: {
          forma_pago: formaPago,
          dias_credito: diasCredito,
          origen_vencimiento: vencimiento.origen,
          fecha_factura: fechaDoc,
          fecha_vencimiento: dueDate,
          valor_cxp: valorCxP,
          valor_payments: conciliableSiigo,
          neto_a_pagar: netoAPagar,
          total_retenciones: retenciones,
          total_retenciones_siigo: sumaRetencionesSiigo,
          retenciones_detalle: retencionesRecalculadas.map((r) => ({
            tipo: r.tipo,
            id: r.id,
            porcentaje: r.porcentaje,
            base: r.base,
            en_renglon: r.enRenglon,
            valor_documento: r.value,
            valor_calculado_siigo: r.valor_siigo,
          })),
        },
        valores: {
          subtotal,
          iva,
          impoconsumo,
          total_factura: totalFactura,
          retenciones,
          neto_a_pagar: netoAPagar,
          total_payments: sumaPagos,
          diferencia,
        },
        payload,
        intento_at: new Date().toISOString(),
      };
      console.log(
        "[siigo][causacion] purchase total:",
        netoAPagar,
        "| retention value:",
        sumaRetencionesEnviadas,
        "| payment value:",
        totalFactura,
        "| neto contable proveedor:",
        netoAPagar,
      );
      console.log("========== CAUSACIÓN ANTES DE ENVIAR ==========");
      items.forEach((it, i) => {
        const prod = it.type === "Product" ? porCodigo.get(it.code) : undefined;
        console.log(`Renglón ${i + 1}:`, {
          product_name: prod?.name ?? it.description,
          product_code: it.type === "Product" ? it.code : null,
          item_type: it.type,
          account_code: it.account_code,
          category: prod?.category ?? null,
          siigo_cost_center_id: costCenterId,
          siigo_payment_id: paymentId,
          quantity: it.quantity,
          price: it.price,
          subtotal,
          iva,
          total: totalFactura,
        });
      });
      console.log("===============================================");
      console.log("========== PAYLOAD SIIGO ==========");
      console.log(JSON.stringify(payload, null, 2));
      console.log("===================================");

      type SiigoPurchaseResponse = {
        id?: string;
        number?: number | string;
        name?: string;
        total?: number;
        retentions?: unknown;
        payments?: unknown;
        metadata?: { created?: string };
        _links?: { self?: { href?: string } };
      };
      let payloadEnviado: unknown = payload;
      // Valor de payments realmente aceptado por Siigo (puede llevar centavos si Siigo
      // recalculó la retención). Se usa en la verificación posterior.
      let valorPagoEnviado = conciliableSiigo;
      // NO se reintenta alterando el total de la compra: el total siempre es Subtotal + IVA.
      // Único reintento permitido: cuando Siigo rechaza el CONCILIABLE de payments
      // (invalid_total_payments) porque, en esta estructura, no descuenta las
      // retenciones del documento. Se reenvía el mismo documento con payments = total
      // bruto. Nunca se altera el total de la factura ni el asiento contable.
      // Reintentos SOLO sobre el conciliable de payments (nunca sobre el total de la
      // factura, el asiento ni las retenciones): cuando Siigo recalcula una retención
      // con centavos distintos, informa en el error el conciliable exacto que espera y
      // se reenvía el MISMO documento con ese valor.
      let res: SiigoPurchaseResponse | null = null;
      let intentoValor = conciliableSiigo;
      let intentoExacto = false;
      // Diferencia por redondeo a pesos enteros que Siigo aplicó a su total (tolerada en la verificación).
      let redondeoSiigo = 0;
      let ultimoError: unknown = null;
      const intentos: Array<{ valor: number; error: string | null }> = [];
      for (let intento = 0; intento < 5 && res == null; intento += 1) {
        const payloadIntento =
          intento === 0
            ? payload
            : construirPayload(totalDocumentoSiigo, intentoValor, intentoExacto);
        payloadEnviado = payloadIntento;
        valorPagoEnviado = intentoValor;
        try {
          res = await siigoPost<SiigoPurchaseResponse>("/v1/purchases", payloadIntento);
          intentos.push({ valor: intentoValor, error: null });
        } catch (e) {
          const raw = e instanceof Error ? e.message : JSON.stringify(e);
          intentos.push({ valor: intentoValor, error: raw });
          ultimoError = e;
          // Siigo exige consecutivo manual para este tipo de documento: se obtiene
          // el siguiente número disponible y se reenvía el MISMO documento.
          if (raw.includes("parameter_required") && /"number"/.test(raw)) {
            const siguiente = await siigoNextPurchaseNumber(documentId, documentInfo.consecutive);
            if (documentNumber == null || siguiente > documentNumber) documentNumber = siguiente;
            else documentNumber += 1;
            console.log("[siigo][consecutivo] Siigo requiere number →", documentNumber);
            continue;
          }
          // Consecutivo ya usado: se avanza al siguiente y se reintenta.
          if (documentNumber != null && /already exist|ya existe|duplicate/i.test(raw)) {
            documentNumber += 1;
            continue;
          }
          // Algunas empresas informan de forma incompleta la capacidad de centros de
          // costo del FC. Si la API confirma que el documento no los admite, se elimina
          // únicamente ese campo y se reintenta la misma factura una sola vez.
          if (
            costCenterId != null &&
            raw.includes("document_settings") &&
            /cost_center/i.test(raw)
          ) {
            console.warn(
              "[siigo][centro-costo] El tipo FC no admite centro de costo; reintento sin ese campo.",
            );
            costCenterId = null;
            continue;
          }
          if (raw.includes("documents_service")) {
            // Diagnóstico automático: variantes de prueba que se eliminan si Siigo las crea.
            const { siigoDelete } = await import("./siigo.server");
            const totalCap = ivaCapitalizado;
            const idsRet = new Set(retencionesSiigo.map((x) => String(x.id)));
            const variantes: Array<{ nombre: string; causa: string; payload: unknown }> = [];
            if (totalCap > 0) {
              const itemsSinIva = itemsConRetencion.filter((_, i) => !renglonesSinRetencion.has(i));
              variantes.push({
                nombre: "Sin el renglón de IVA capitalizado",
                causa: `Siigo no acepta el renglón de IVA capitalizado en la cuenta ${itemsConRetencion.find((_, i) => renglonesSinRetencion.has(i))?.account_code ?? ""}.`,
                payload: construirPayload(
                  r2(totalDocumentoSiigo - totalCap),
                  r2(intentoValor - totalCap),
                  intentoExacto,
                  { items: itemsSinIva },
                ),
              });
            }
            if (retencionesSiigo.length > 0) {
              const itemsSinRet = itemsConRetencion.map((it) => ({
                ...it,
                tax_ids: it.tax_ids.filter((id) => !idsRet.has(String(id))),
              }));
              variantes.push({
                nombre: "Sin la retención",
                causa: `Siigo no acepta la retención ${retencionesSiigo.map((x) => `${x.tipo} (ID ${x.id})`).join(", ")} en esta compra.`,
                payload: construirPayload(totalDocumentoSiigo, totalDocumentoSiigo, true, {
                  items: itemsSinRet,
                  sinRetenciones: true,
                }),
              });
            }
            const diagnostico: Array<Record<string, unknown>> = [
              { variante: "Envío completo", payload: payloadIntento, respuesta: raw },
            ];
            let causa: string | null = null;
            for (const v of variantes) {
              try {
                const prueba = await siigoPost<SiigoPurchaseResponse>("/v1/purchases", v.payload);
                let eliminado = false;
                let errorEliminar: string | null = null;
                if (prueba.id) {
                  try {
                    await siigoDelete(`/v1/purchases/${prueba.id}`);
                    eliminado = true;
                  } catch (de) {
                    errorEliminar = de instanceof Error ? de.message : String(de);
                  }
                }
                diagnostico.push({
                  variante: v.nombre,
                  payload: v.payload,
                  respuesta: prueba,
                  funciono: true,
                  documento_prueba: prueba.name ?? prueba.id ?? null,
                  eliminado,
                  error_eliminar: errorEliminar,
                });
                causa =
                  v.causa +
                  (eliminado
                    ? " El documento de prueba se eliminó en Siigo."
                    : ` ATENCIÓN: no se pudo eliminar el documento de prueba ${prueba.name ?? prueba.id}; anúlelo en Siigo.`);
                break;
              } catch (ve) {
                diagnostico.push({
                  variante: v.nombre,
                  payload: v.payload,
                  respuesta: ve instanceof Error ? ve.message : String(ve),
                  funciono: false,
                });
              }
            }
            siigoAttemptTrace = {
              ...siigoAttemptTrace,
              diagnostico_documents_service: diagnostico,
              causa_identificada: causa,
            };
            throw new Error(
              `Siigo rechazó la compra (documents_service). ` +
                (causa
                  ? `Causa identificada: ${causa}`
                  : "Ningún intento de diagnóstico funcionó; la causa no está en el renglón de IVA ni en la retención.") +
                " Ver detalle muestra el JSON y la respuesta de cada intento. No se creó la factura.",
            );
          }
          // Cuenta de nivel superior (no transaccional): se dice cuál renglón y qué hacer, en lugar del JSON de Siigo.
          if (raw.includes("account_not_allowed")) {
            const idx = Number(/item\[(\d+)\]\.code/.exec(raw)?.[1] ?? -1);
            const cuentaRechazada = /The code (\d+)/.exec(raw)?.[1] ?? "";
            const renglon = idx >= 0 ? itemsEnvio[idx] : undefined;
            throw new Error(
              `Renglón ${idx >= 0 ? idx + 1 : "?"}${renglon ? ` («${String((renglon as { description?: string }).description ?? "").slice(0, 60)}»)` : ""}: la cuenta ${cuentaRechazada} no admite movimiento en Siigo (es una cuenta de nivel superior; el movimiento va en su cuenta auxiliar de 8 dígitos). Cambie la cuenta del renglón por la auxiliar y vuelva a causar. No se creó la factura.`,
            );
          }
          if (!raw.includes("invalid_total_payments")) throw e;
          const exacto = conciliableInformadoPorSiigo(raw);
          const ajusteRedondeo = ajusteRedondeoSiigo(exacto, valorCxP);
          if (
            exacto != null &&
            ajusteRedondeo != null &&
            Math.abs(exacto - intentoValor) > 0.0001
          ) {
            redondeoSiigo = ajusteRedondeo;
            console.log(
              "[siigo][payments] Siigo rechazó",
              intentoValor,
              "→ conciliable informado por Siigo:",
              exacto,
            );
            intentoValor = exacto;
            intentoExacto = true;
            continue;
          }
          // Sin valor informado: el rechazo no se puede corregir automáticamente.
          throw new Error(
            mensajeDiferenciaPagos({ ...validacionPago, valorPago: intentoValor }, raw),
          );
        }
      }
      if (res == null)
        throw ultimoError ?? new Error("Siigo no aceptó la forma de pago de la factura.");
      siigoAttemptTrace = {
        ...siigoAttemptTrace,
        intentos_payments: intentos,
      } as typeof siigoAttemptTrace;
      siigoAttemptTrace = { ...siigoAttemptTrace, resultado: "aceptado", response: res };
      console.log("[siigo][causacion] Respuesta completa de Siigo:", JSON.stringify(res, null, 2));
      // Verificación posterior obligatoria: se consulta el documento creado en Siigo.
      let verificacion: unknown = null;
      if (!res.id) {
        throw new Error("Siigo respondió sin el ID de la factura de compra creada.");
      }
      // Persist remote identity BEFORE verification: a failed read-back must never duplicate it.
      const identity = await supabase
        .from("invoices")
        .update({
          siigo_id: String(res.id),
          siigo_number: String(res.name ?? res.number ?? res.id),
          siigo_status: "error",
          siigo_error_kind: "creado_diferencia",
          siigo_error: "Diferencia Siigo: documento creado, pendiente de verificar.",
        })
        .eq("id", inv.id);
      if (identity.error)
        throw new Error(
          "Siigo creó el documento, pero no se pudo guardar su identificación. No reenvíe la factura.",
        );
      verificacion = await siigoGet<unknown>(`/v1/purchases/${res.id}`);
      const doc = verificacion as {
        total?: number;
        balance?: number;
        payments?: Array<{ value?: number }>;
        retentions?: Array<{ id?: number | string; value?: number }>;
        items?: Array<{ taxes?: Array<{ id?: number | string; type?: string; value?: number }> }>;
      };
      const pagoSiigo = r2((doc.payments ?? []).reduce((acc, p) => acc + Number(p.value ?? 0), 0));
      const retSiigo = r2(
        (doc.retentions ?? []).reduce((acc, x) => acc + Number(x.value ?? 0), 0) +
          (doc.items ?? []).reduce(
            (sum, item) =>
              sum +
              (item.taxes ?? [])
                .filter((tax) =>
                  retencionesEnItem.some((retention) => String(retention.id) === String(tax.id)),
                )
                .reduce((taxSum, tax) => taxSum + Number(tax.value ?? 0), 0),
            0,
          ),
      );
      console.log("[siigo][verificacion] GET /v1/purchases/" + res.id, {
        total_siigo: doc.total,
        saldo_siigo: doc.balance,
        payment_siigo: pagoSiigo,
        retencion_aplicada_siigo: retSiigo,
        total_factura_local: totalFactura,
        neto_local: netoAPagar,
        retenciones_local: retenciones,
      });
      const mismatches = purchaseReadbackErrors(doc, {
        total: totalFactura,
        iva: ivaVerificacion,
        impoconsumo,
        retentions: retencionesVerificacion,
        returnedRetentions: retSiigo,
        payable: r2(valorCxP - (retencionesVerificacion - retenciones)),
        ivaIds: [...ivaSiigoPorPosicion.values(), ...(ivaTaxId == null ? [] : [ivaTaxId])],
        toleranciaRedondeoSiigo: redondeoSiigo,
      });
      if (mismatches.length) {
        await supabase
          .from("invoices")
          .update({
            siigo_trace: {
              resultado: "Diferencia Siigo",
              diferencias: mismatches,
              inc_como_costo: adaptacion.incAsCost,
              iva_capitalizado: ivaCapitalizado,
              redondeo_proveedor: redondeoProveedor,
              comparacion: purchaseReadbackComparison(doc, {
                total: totalFactura,
                iva: ivaVerificacion,
                impoconsumo,
                retentions: retencionesVerificacion,
                returnedRetentions: retSiigo,
                payable: r2(valorCxP - (retencionesVerificacion - retenciones)),
                ivaIds: [...ivaSiigoPorPosicion.values(), ...(ivaTaxId == null ? [] : [ivaTaxId])],
                toleranciaRedondeoSiigo: redondeoSiigo,
              }),
              siigo_request: payloadEnviado,
              siigo_respuesta: res,
              siigo_verificacion: verificacion,
              valores: { total: inv.total, iva: inv.iva, impoconsumo: inv.impoconsumo },
            } as Json,
          })
          .eq("id", inv.id);
        throw new Error(
          "Diferencia Siigo: " + mismatches.join("; ") + ". No reenvíe el documento creado.",
        );
      }
      if (Math.abs(pagoSiigo - valorPagoEnviado) > 0.005) {
        throw new Error(
          "El payment devuelto por Siigo no coincide con el total conciliable de la compra.",
        );
      }
      if (retencionesSiigo.length > 0 && retSiigo <= 0) {
        throw new Error("Siigo creó la compra pero no registró la retención enviada.");
      }
      // Verificación posterior: la retención debe quedar realmente aplicada en Siigo.
      const verificacionDoc = verificacion as {
        retentions?: Array<{ id?: number | string; value?: number }>;
        items?: Array<{ taxes?: Array<{ id?: number | string; value?: number }> }>;
      };
      const retencionesRespuesta = Array.isArray(verificacionDoc.retentions)
        ? verificacionDoc.retentions
        : [];
      // Las retenciones deben aparecer en el arreglo de retenciones del documento.
      const itemsRespuesta = Array.isArray(verificacionDoc.items)
        ? (verificacionDoc.items ?? [])
        : [];
      const retencionesAplicadasEnRenglon = itemsRespuesta.flatMap((item) =>
        (item.taxes ?? []).filter((tax) =>
          retencionesEnItem.some((retention) => String(retention.id) === String(tax.id)),
        ),
      );
      const aplicadas = retencionesRespuesta.length + retencionesAplicadasEnRenglon.length;
      if (retencionesSiigo.length > 0 && aplicadas === 0) {
        throw new Error(
          "Siigo creó la compra pero la verificación no encontró la retención aplicada.",
        );
      }

      const syncedAt = new Date().toISOString();
      const siigoId = res.id ? String(res.id) : null;
      const siigoNumber = res.name
        ? String(res.name)
        : res.number != null
          ? String(res.number)
          : null;
      const documentUrl = res._links?.self?.href ?? null;

      const anticipo = Number((inv as { advance_amount?: number | null }).advance_amount ?? 0);
      const pendientes: Array<{
        kind: "ajuste_peso" | "anticipo";
        amount: number;
        account: string | null;
        label: string;
      }> = [];
      if (redondeoProveedor !== 0)
        pendientes.push({
          kind: "ajuste_peso",
          amount: redondeoProveedor,
          account: cuentaAjuste ?? "42958101",
          label: "Con ajuste pendiente al pago",
        });
      if (anticipo > 0)
        pendientes.push({
          kind: "anticipo",
          amount: anticipo,
          account: null,
          label: "Anticipo pendiente de cruzar",
        });
      const trace = {
        company_id: inv.company_id,
        factura: [inv.prefix, inv.number].filter(Boolean).join("-"),
        proveedor: {
          nit: inv.provider_nit,
          nombre: inv.provider_name ?? null,
          siigo_id: tercero?.id ?? null,
          tercero: tercero?.action ?? null,
          tercero_mensaje: tercero?.message ?? null,
        },

        renglones: items.map((it) => ({
          descripcion: it.description,
          tipo_item: it.item_type,
          cuenta_puc: it.account_code,
          codigo: it.type === "Product" ? it.code : null,
          cantidad: it.quantity,
          precio: it.price,
          tax_ids: itemsConRetencion.find((x) => x.code === it.code)?.tax_ids ?? it.tax_ids,
        })),
        iva: {
          siigo_id: ivaTaxId != null ? String(ivaTaxId) : null,
          nombre: ivaTaxName,
          tarifa: ivaTaxRate,
          valor: iva,
        },
        retenciones: retencionesTrace,
        centro_costo: { nombre: centroEmpresa ?? null, siigo_id: costCenterId ?? null },
        valores: {
          subtotal,
          iva,
          impoconsumo,
          total: totalFactura,
          retenciones: retenciones,
          neto_a_pagar: netoAPagar,
        },
        siigo_request: payloadEnviado,
        siigo_respuesta: res,
        siigo_verificacion: verificacion,
        inc_como_costo: adaptacion.incAsCost,
        iva_capitalizado: ivaCapitalizado,
        redondeo_proveedor: redondeoProveedor,
        redondeo_siigo: redondeoSiigo,
        representacion: adaptacion.notes,
        siigo_documento_id: siigoId,
        siigo_documento_numero: siigoNumber,
        retenciones_aplicadas_en_siigo: [...retencionesRespuesta, ...retencionesAplicadasEnRenglon],
        enviado_at: syncedAt,
        resultado: "sincronizada",
      } as unknown as Json;

      await supabase
        .from("invoices")
        .update({
          siigo_status: "sincronizada",
          // Solo tras la confirmación real de Siigo la factura pasa al histórico.
          status: "historico",
          siigo_id: siigoId,
          siigo_number: siigoNumber,
          siigo_document_url: documentUrl,
          siigo_synced_at: syncedAt,
          siigo_synced_by: userId,
          siigo_error: null,
          siigo_trace: trace,
          siigo_pending_label: pendientes.length
            ? pendientes.map((p) => p.label).join(" · ")
            : null,
        })
        .eq("id", invoiceId);
      for (const p of pendientes) {
        await supabase.from("siigo_pending_settlements").upsert(
          {
            company_id: inv.company_id,
            invoice_id: inv.id,
            kind: p.kind,
            amount: p.amount,
            account_code: p.account,
            provider_nit: inv.provider_nit,
            provider_name: inv.provider_name,
            invoice_label: [inv.prefix, inv.number].filter(Boolean).join("-"),
            siigo_number: siigoNumber,
            created_by: userId,
          },
          { onConflict: "invoice_id,kind" },
        );
      }

      return {
        ok: true,
        siigoId,
        siigoNumber,
        documentUrl,
        syncedAt,
        status: "sincronizada",
        error: null,
        supplierAction: tercero?.action ?? null,
        supplierId: tercero?.id ?? null,
        supplierMessage: tercero?.message ?? null,
      };
    } catch (e) {
      const raw = e instanceof Error ? e.message : JSON.stringify(e);
      // Los mensajes ya redactados por la validación de forma de pago se conservan tal cual.
      const yaLegible =
        /^Diferencia Siigo|^Diferencia con la fuente|^Siigo /.test(raw) ||
        /^Factura no (causada|enviada)/.test(raw) ||
        /^No fue posible (crear|crear automáticamente) el tercero/.test(raw) ||
        /^No se puede causar la factura porque no tiene número/.test(raw);
      let message = yaLegible ? raw : mensajeSiigoAmigable(raw);
      // Si el tercero ya estaba resuelto, el error corresponde a la compra.
      if (tercero && !yaLegible)
        message = `El tercero fue ${tercero.action} correctamente en Siigo, pero la factura no pudo causarse: ${message}`;
      console.error("[siigo][causacion] error:", message);
      const existingTrace = await supabase
        .from("invoices")
        .select("siigo_trace, siigo_id, siigo_number")
        .eq("id", inv.id)
        .maybeSingle();
      const creadoEnSiigo = !!(existingTrace.data?.siigo_id || existingTrace.data?.siigo_number);
      const failedTrace = {
        ...((existingTrace.data?.siigo_trace as object) ?? {}),
        ...siigoAttemptTrace,
        resultado: "rechazado",
        // Trazabilidad completa del rechazo, sin necesidad de revisar el código.
        factura: [inv.prefix, inv.number].filter(Boolean).join("-"),
        proveedor: {
          nombre: inv.provider_name ?? null,
          nit: inv.provider_nit ?? null,
          siigo_id: tercero?.id ?? null,
          tercero: tercero?.action ?? "no_resuelto",
        },
        error: message,
        error_raw: raw,
        codigo_error_siigo: /"code"\s*:\s*"([^"]+)"/.exec(raw)?.[1] ?? null,
        fallo_at: new Date().toISOString(),
      } as unknown as Json;
      await supabase
        .from("invoices")
        .update({
          siigo_trace: failedTrace,
        })
        .eq("id", invoiceId);
      await supabase
        .from("invoices")
        // Si Siigo falla, la factura CONSERVA su causación y queda como "Error Siigo"
        // para corregirla y reintentar el envío sin rehacer el comprobante.
        .update({
          siigo_status: "error",
          siigo_error: message,
          siigo_error_kind: creadoEnSiigo ? "creado_diferencia" : "sin_crear",
          siigo_synced_by: userId,
          status: "causada",
        })
        .eq("id", invoiceId);
      return {
        ok: false,
        siigoId: null,
        siigoNumber: null,
        documentUrl: null,
        syncedAt: null,
        status: "error",
        error: message,
        supplierAction: tercero?.action ?? null,
        supplierId: tercero?.id ?? null,
        supplierMessage: tercero?.message ?? null,
      };
    }
}

export type SiigoProduct = { id: string; code: string; name: string };

/** Importa productos y servicios desde Siigo (catálogo local con cuenta contable). */
export const siigoImportProducts = createServerFn({ method: "POST" })
  .middleware([requireSupabaseAuth])
  .inputValidator((input: { companyId: string }) => {
    if (!input?.companyId) throw new Error("companyId requerido");
    return input;
  })
  .handler(async ({ data, context }) => {
    const { fetchAllSiigoProducts, upsertSiigoProducts } = await import("./siigo-products.server");
    const { siigoUseCompany } = await import("./siigo.server");
    await siigoUseCompany(data.companyId);
    const list = await fetchAllSiigoProducts();
    // La sincronización siempre se ejecuta contra la empresa activa.
    const stats = await upsertSiigoProducts(context.supabase, data.companyId, list);
    console.log("[siigo][productos] Sincronización:", JSON.stringify(stats));
    return stats;
  });

/** Busca un producto en Siigo por código o nombre (para renglones de inventario). */
export const siigoFindProduct = createServerFn({ method: "POST" })
  .middleware([requireSupabaseAuth])
  .inputValidator((input: { query: string; companyId: string }) => {
    if (!input?.query) throw new Error("query requerido");
    if (!input?.companyId) throw new Error("companyId requerido");
    return input;
  })
  .handler(async ({ data }): Promise<SiigoProduct[]> => {
    const { siigoGet, siigoUseCompany } = await import("./siigo.server");
    await siigoUseCompany(data.companyId);
    type P = { id?: string; code?: string; name?: string };
    const res = await siigoGet<{ results?: P[] }>(
      `/v1/products?page_size=25&code=${encodeURIComponent(data.query)}`,
    );
    const results = res.results ?? [];
    if (results.length > 0) {
      return results.map((p) => ({
        id: String(p.id ?? ""),
        code: String(p.code ?? ""),
        name: String(p.name ?? ""),
      }));
    }
    const byName = await siigoGet<{ results?: P[] }>(
      `/v1/products?page_size=25&name=${encodeURIComponent(data.query)}`,
    );
    return (byName.results ?? []).map((p) => ({
      id: String(p.id ?? ""),
      code: String(p.code ?? ""),
      name: String(p.name ?? ""),
    }));
  });

/** Diagnóstico autenticado de catálogos que intervienen en Facturas de Compra. */
export const siigoPurchaseCatalogDiagnostics = createServerFn({ method: "POST" })
  .middleware([requireSupabaseAuth])
  .inputValidator((input: { companyId: string }) => {
    if (!input?.companyId) throw new Error("companyId requerido");
    return input;
  })
  .handler(async ({ data }) => {
    const { siigoGet, siigoUseCompany } = await import("./siigo.server");
    await siigoUseCompany(data.companyId);
    const [taxes, paymentTypes, purchases] = await Promise.all([
      siigoGet<Json>("/v1/taxes"),
      siigoGet<Json>("/v1/payment-types?document_type=FC"),
      siigoGet<Json>("/v1/purchases?page=1&page_size=100"),
    ]);
    return { taxes, paymentTypes, purchases };
  });

/** Crea un producto en Siigo. Solo se ejecuta con autorización explícita del usuario. */
export const siigoCreateProduct = createServerFn({ method: "POST" })
  .middleware([requireSupabaseAuth])
  .inputValidator(
    (input: { code: string; name: string; accountGroup?: number; companyId: string }) => {
      if (!input?.code || !input?.name) throw new Error("code y name requeridos");
      if (!input?.companyId) throw new Error("companyId requerido");
      return input;
    },
  )
  .handler(async ({ data }): Promise<SiigoProduct> => {
    const { siigoGet, siigoPost, siigoUseCompany } = await import("./siigo.server");
    await siigoUseCompany(data.companyId);
    let group = data.accountGroup;
    if (!group) {
      const groups = await siigoGet<{ id?: number; active?: boolean }[]>("/v1/account-groups");
      group = (Array.isArray(groups) ? groups : []).find((g) => g.active !== false && g.id)?.id;
    }
    if (!group) throw new Error("Siigo no devolvió grupos de inventario para crear el producto.");
    const res = await siigoPost<{ id?: string; code?: string; name?: string }>("/v1/products", {
      code: data.code,
      name: nombreProductoSiigo(data.name),
      account_group: group,
      type: "Product",
      stock_control: true,
    });
    return {
      id: String(res.id ?? ""),
      code: String(res.code ?? data.code),
      name: String(res.name ?? data.name),
    };
  });

// ---------------------------------------------------------------------------
// Credenciales de Siigo administradas desde la aplicación.
// ---------------------------------------------------------------------------

export const siigoSaveCredentials = createServerFn({ method: "POST" })
  .middleware([requireSupabaseAuth])
  .inputValidator(
    (input: { username: string; accessKey: string; partnerId: string; companyId: string }) => {
      if (!input?.companyId) throw new Error("Selecciona la empresa antes de guardar la conexión.");
      if (!input?.username?.trim()) throw new Error("El usuario API es obligatorio.");
      if (!input?.accessKey?.trim())
        throw new Error("La clave de API (Access Key) es obligatoria.");
      return {
        companyId: input.companyId,
        username: input.username.trim(),
        accessKey: input.accessKey.trim(),
        partnerId: (input.partnerId ?? "").trim(),
      };
    },
  )
  .handler(async ({ data }) => {
    const { saveSiigoOverrides, siigoGet } = await import("./siigo.server");
    await saveSiigoOverrides(data);
    try {
      await siigoGet("/v1/users");
      return { ok: true, error: null as string | null };
    } catch (e) {
      return { ok: false, error: e instanceof Error ? e.message : String(e) };
    }
  });
