// Compras registradas en Siigo (lectura en vivo) para conciliarlas con el token de la DIAN. Solo lee.
import { createServerFn } from "@tanstack/react-start";

import { requireSupabaseAuth } from "@/integrations/supabase/auth-middleware";

export type CompraSiigoResumen = {
  id: string | null;
  name: string | null;
  date: string | null;
  nit: string;
  factura: string;
  total: number | null;
};

export type ComprasSiigoDelPeriodo = {
  compras: CompraSiigoResumen[];
  escaneadas: number;
  completo: boolean;
};

const MAX_PAGINAS = 60;
const PRESUPUESTO_MS = 50_000;

export const comprasSiigoDelPeriodo = createServerFn({ method: "POST" })
  .middleware([requireSupabaseAuth])
  .inputValidator((input: { companyId: string; desde: string; hasta: string }) => {
    if (!input?.companyId) throw new Error("companyId requerido");
    if (!/^\d{4}-\d{2}-\d{2}$/.test(input.desde ?? "") || !/^\d{4}-\d{2}-\d{2}$/.test(input.hasta ?? ""))
      throw new Error("Fechas inválidas (AAAA-MM-DD).");
    return input;
  })
  .handler(async ({ data, context }): Promise<ComprasSiigoDelPeriodo> => {
    const { data: emp, error } = await context.supabase.from("companies").select("id").eq("id", data.companyId).maybeSingle();
    if (error || !emp) throw new Error("Empresa no encontrada.");
    const { siigoGet, siigoUseCompany } = await import("./siigo.server");
    await siigoUseCompany(data.companyId);
    // El listado de compras de Siigo filtra por fecha de CREACIÓN: las facturas del mes pueden haberse creado después,
    // así que se lee desde el inicio del periodo (sin tope final) y se filtra por la fecha del documento.
    type Doc = {
      id?: string;
      name?: string;
      date?: string;
      total?: number;
      supplier?: { identification?: string | number };
      provider_invoice?: { prefix?: string; number?: string | number };
    };
    const inicio = Date.now();
    const compras: CompraSiigoResumen[] = [];
    let escaneadas = 0;
    let completo = false;
    for (let pagina = 1; pagina <= MAX_PAGINAS; pagina += 1) {
      if (Date.now() - inicio > PRESUPUESTO_MS) break;
      const r = await siigoGet<{ results?: Doc[] } | Doc[]>(
        `/v1/purchases?created_start=${data.desde}&page=${pagina}&page_size=100`,
      );
      const lista = Array.isArray(r) ? r : (r.results ?? []);
      escaneadas += lista.length;
      for (const c of lista) {
        const fecha = c.date ? String(c.date).slice(0, 10) : null;
        const pi = c.provider_invoice;
        const factura = [pi?.prefix, pi?.number].filter((x) => x != null && String(x).trim()).join("");
        compras.push({
          id: c.id ?? null,
          name: c.name ?? null,
          date: fecha,
          nit: String(c.supplier?.identification ?? "").replace(/\D/g, ""),
          factura,
          total: c.total != null ? Number(c.total) : null,
        });
      }
      if (lista.length < 100) {
        completo = true;
        break;
      }
    }
    return {
      // Las del periodo y las que no traen fecha; el resto de meses solo sirve para cruzar facturas de otro mes.
      compras,
      escaneadas,
      completo,
    };
  });
