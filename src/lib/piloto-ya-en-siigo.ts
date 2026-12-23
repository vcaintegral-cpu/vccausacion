// Piloto automático — borradores que ya están registrados en Siigo (lógica pura).
// Cuando la contadora registra una compra directamente en Siigo, el borrador de la herramienta sigue ahí: el piloto
// lo seguiría evaluando, preguntando por correo su cuenta o su retención y hasta intentaría enviarlo (duplicado).
// Aquí se reconoce por el mismo criterio de la Conciliación DIAN: tercero + número de la factura del proveedor
// (o el CUFE cuando los dos lo traen), sin importar guiones, ceros a la izquierda ni el dígito de verificación.
import { claveFactura } from "./conciliacion-dian";

/** Lo que se necesita de cada compra de Siigo (lo entrega `leerPaginasSiigoCore`). */
export type DocSiigoResumenLike = {
  id: string | null;
  name: string | null;
  nit: string;
  factura: string;
  cufe: string | null;
  esNota: boolean;
};

export type BorradorCandidato = {
  id: string;
  prefix: string | null;
  number: string | null;
  provider_nit: string | null;
  cufe?: string | null;
};

export type YaEnSiigo = {
  borrador: BorradorCandidato;
  /** Documento de Siigo con el que coincide. */
  siigo: { id: string | null; name: string | null };
  por: "cufe" | "factura";
};

/** Cruza los borradores con las compras que Siigo ya tiene. Un borrador solo cruza con una compra (la primera). */
export function emparejarYaEnSiigo(
  borradores: BorradorCandidato[],
  siigo: DocSiigoResumenLike[],
): YaEnSiigo[] {
  const porClave = new Map<string, DocSiigoResumenLike>();
  const porCufe = new Map<string, DocSiigoResumenLike>();
  for (const c of siigo) {
    // Las notas (débito/crédito) se registran sin el número del proveedor: no sirven para este cruce.
    if (c.esNota) continue;
    if (c.factura) {
      const k = claveFactura(c.nit, c.factura);
      if (!porClave.has(k)) porClave.set(k, c);
    }
    if (c.cufe) porCufe.set(c.cufe.trim().toLowerCase(), c);
  }
  const salida: YaEnSiigo[] = [];
  for (const b of borradores) {
    const cufe = (b.cufe ?? "").trim().toLowerCase();
    const numero = [b.prefix, b.number].filter((x) => x != null && String(x).trim()).join("");
    const porC = cufe ? porCufe.get(cufe) : undefined;
    const porN = numero ? porClave.get(claveFactura(b.provider_nit, numero)) : undefined;
    const hallada = porC ?? porN;
    if (!hallada) continue;
    salida.push({
      borrador: b,
      siigo: { id: hallada.id, name: hallada.name },
      por: porC ? "cufe" : "factura",
    });
  }
  return salida;
}
