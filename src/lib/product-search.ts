type ProductoBuscable = { code: string; name: string; category?: string | null };

const normalizar = (s: string) => s.normalize("NFD").replace(/[\u0300-\u036f]/g, "").toLowerCase().trim();

/** La preferencia solo limita la búsqueda por categoría; no elimina opciones del catálogo. */
export function coincideBusquedaProducto(
  producto: ProductoBuscable,
  busqueda: string,
  preferencias?: Record<string, string>,
): boolean {
  if (!preferencias) {
    return `${producto.code} ${producto.name} ${producto.category ?? ""}`.toLowerCase().includes(busqueda.toLowerCase());
  }
  const q = normalizar(busqueda);
  if (!q) return true;
  const preferidos = Object.entries(preferencias ?? {}).filter(([categoria]) => normalizar(categoria).includes(q));
  if (preferidos.length) return preferidos.some(([, codigo]) => producto.code === codigo);
  return normalizar(`${producto.code} ${producto.name} ${producto.category ?? ""}`).includes(q);
}