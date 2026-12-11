/**
 * Resumen de los motivos por los que los pagos quedan «por revisar»: agrupa los mensajes parecidos (mismo texto con
 * distintos valores, facturas o terceros) para ver qué falla más y poder corregirlo de raíz.
 */
export function motivoGeneral(m: string): string {
  return String(m ?? "")
    .replace(/«[^»]*»/g, "«…»")
    .replace(/\$\s?[\d.,]+/g, "$#")
    .replace(/\d[\d.,-]*/g, "#")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, 120);
}

export function resumenMotivos(
  filas: Array<{ motivos?: string[] | null }>,
  max = 8,
): Array<{ motivo: string; n: number; ejemplo: string }> {
  const cuenta = new Map<string, { n: number; ejemplo: string }>();
  for (const f of filas) {
    const lista = f.motivos?.length ? f.motivos : ["Sin motivo registrado"];
    const vistos = new Set<string>();
    for (const m of lista) {
      const k = motivoGeneral(m);
      if (!k || vistos.has(k)) continue;
      vistos.add(k);
      const x = cuenta.get(k) ?? { n: 0, ejemplo: m };
      x.n += 1;
      cuenta.set(k, x);
    }
  }
  return [...cuenta]
    .map(([motivo, v]) => ({ motivo, n: v.n, ejemplo: v.ejemplo }))
    .sort((a, b) => b.n - a.n)
    .slice(0, max);
}
