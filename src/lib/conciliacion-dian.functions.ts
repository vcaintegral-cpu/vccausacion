// Documentos registrados en Siigo (lectura en vivo, por páginas) para conciliarlos con el token de la DIAN. Solo lee.
import { createServerFn } from "@tanstack/react-start";

import { requireSupabaseAuth } from "@/integrations/supabase/auth-middleware";

export type EndpointSiigo = "purchases" | "debit-notes" | "invoices" | "credit-notes";

export type DocSiigoResumen = {
  id: string | null;
  name: string | null;
  date: string | null;
  /** Tercero: proveedor (compras) o cliente (ventas). */
  nit: string;
  /** Compras: número de la factura del proveedor. Ventas: número electrónico/consecutivo del documento. */
  factura: string;
  cufe: string | null;
  total: number | null;
  esNota: boolean;
};

export type PaginaSiigo = {
  registros: DocSiigoResumen[];
  /** Siguiente página por leer, o null si ya se leyó todo. */
  siguientePagina: number | null;
  /** El endpoint no existe o no está disponible para esta cuenta de Siigo. */
  noDisponible: boolean;
  escaneadas: number;
};

const PAGINAS_POR_LLAMADA = 25;
const PRESUPUESTO_MS = 25_000;

/**
 * Lee de Siigo una tanda de páginas de documentos (compras, notas débito/crédito o ventas) desde una fecha de
 * creación. Requiere que la conexión de la empresa ya esté fijada con `siigoUseCompany`.
 */
export async function leerPaginasSiigoCore(
  endpoint: EndpointSiigo,
  desde: string,
  pagina0: number,
): Promise<PaginaSiigo> {
  const { siigoGet } = await import("./siigo.server");
  type Doc = {
    id?: string;
    name?: string;
    number?: string | number;
    date?: string;
    total?: number;
    supplier?: { identification?: string | number };
    customer?: { identification?: string | number };
    provider_invoice?: { prefix?: string; number?: string | number };
    stamp?: { cufe?: string | null };
  };
  const inicio = Date.now();
  const registros: DocSiigoResumen[] = [];
  let escaneadas = 0;
  let pagina = pagina0;
  let siguiente: number | null = null;
  for (let n = 0; n < PAGINAS_POR_LLAMADA; n += 1, pagina += 1) {
    if (Date.now() - inicio > PRESUPUESTO_MS) {
      siguiente = pagina;
      break;
    }
    let lista: Doc[];
    try {
      // El listado de Siigo filtra por fecha de CREACIÓN (created_start); la fecha del documento se filtra al cruzar.
      const r = await siigoGet<{ results?: Doc[] } | Doc[]>(
        `/v1/${endpoint}?created_start=${desde}&page=${pagina}&page_size=100`,
      );
      lista = Array.isArray(r) ? r : (r.results ?? []);
    } catch (e) {
      // Un endpoint que Siigo no ofrece (p. ej. notas débito de compra) no detiene el cruce.
      if (pagina === 1 && endpoint !== "purchases" && endpoint !== "invoices")
        return { registros: [], siguientePagina: null, noDisponible: true, escaneadas: 0 };
      throw e;
    }
    escaneadas += lista.length;
    const compras = endpoint === "purchases" || endpoint === "debit-notes";
    for (const c of lista) {
      const pi = c.provider_invoice;
      const facturaProveedor = [pi?.prefix, pi?.number].filter((x) => x != null && String(x).trim()).join("");
      registros.push({
        id: c.id ?? null,
        name: c.name ?? null,
        date: c.date ? String(c.date).slice(0, 10) : null,
        nit: String((compras ? c.supplier?.identification : c.customer?.identification) ?? "").replace(/\D/g, ""),
        factura: compras ? facturaProveedor : String(c.number ?? c.name ?? ""),
        cufe: c.stamp?.cufe ? String(c.stamp.cufe).toLowerCase() : null,
        total: c.total != null ? Number(c.total) : null,
        esNota: endpoint === "debit-notes" || endpoint === "credit-notes" || /^N[DC]\b/i.test(String(c.name ?? "")),
      });
    }
    if (lista.length < 100) {
      siguiente = null;
      break;
    }
    siguiente = pagina + 1;
  }
  return { registros, siguientePagina: siguiente, noDisponible: false, escaneadas };
}

export const leerPaginasSiigo = createServerFn({ method: "POST" })
  .middleware([requireSupabaseAuth])
  .inputValidator(
    (input: { companyId: string; endpoint: EndpointSiigo; desde: string; pagina?: number }) => {
      if (!input?.companyId) throw new Error("companyId requerido");
      if (!["purchases", "debit-notes", "invoices", "credit-notes"].includes(input.endpoint)) throw new Error("Endpoint inválido.");
      if (!/^\d{4}-\d{2}-\d{2}$/.test(input.desde ?? "")) throw new Error("Fecha inválida (AAAA-MM-DD).");
      return { companyId: input.companyId, endpoint: input.endpoint, desde: input.desde, pagina: Math.max(1, Number(input.pagina) || 1) };
    },
  )
  .handler(async ({ data, context }): Promise<PaginaSiigo> => {
    const { data: emp, error } = await context.supabase.from("companies").select("id").eq("id", data.companyId).maybeSingle();
    if (error || !emp) throw new Error("Empresa no encontrada.");
    const { siigoUseCompany } = await import("./siigo.server");
    await siigoUseCompany(data.companyId);
    return leerPaginasSiigoCore(data.endpoint, data.desde, data.pagina);
  });
