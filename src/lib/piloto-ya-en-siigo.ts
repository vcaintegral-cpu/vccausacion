// Piloto automático — borradores que ya están registrados en Siigo (lógica pura).
// Cuando la contadora registra una compra directamente en Siigo, el borrador de la herramienta sigue ahí: el piloto
// lo seguiría evaluando, preguntando por correo su cuenta o su retención y hasta intentaría enviarlo (duplicado).
// Aquí se reconoce por el mismo criterio de la Conciliación DIAN: tercero + número de la factura del proveedor
// (o el CUFE cuando los dos lo traen), sin importar guiones, ceros a la izquierda ni el dígito de verificación.
import { claveFactura, nitSinDv } from "./conciliacion-dian";

/** Lo que se necesita de cada compra de Siigo (lo entrega `leerPaginasSiigoCore`). */
export type DocSiigoResumenLike = {
  id: string | null;
  name: string | null;
  nit: string;
  factura: string;
  cufe: string | null;
  esNota: boolean;
  /** Fecha del documento en Siigo (AAAA-MM-DD) y su total: sirven para reconocer las notas. */
  date?: string | null;
  total?: number | null;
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

export type NotaCandidata = {
  id: string;
  prefix: string | null;
  number: string | null;
  provider_nit: string | null;
  issue_date: string | null;
  /** Total de la nota crédito (puede venir negativo). */
  total: number | null;
};

export type NotaYaEnSiigo = {
  nota: NotaCandidata;
  siigo: { id: string | null; name: string | null };
};

const DIA = 86_400_000;

/**
 * Una nota crédito de proveedor se registra en Siigo como nota DÉBITO (ND) y sin el número de la nota del proveedor.
 * Se reconoce por el mismo tercero, el mismo valor (±$1) y una fecha cercana (±60 días), igual que la Conciliación
 * DIAN. Cada nota de Siigo se usa una sola vez.
 */
export function emparejarNotasYaEnSiigo(
  notas: NotaCandidata[],
  notasDebitoSiigo: DocSiigoResumenLike[],
): NotaYaEnSiigo[] {
  const usadas = new Set<DocSiigoResumenLike>();
  const salida: NotaYaEnSiigo[] = [];
  for (const n of notas) {
    if (n.total == null || !n.provider_nit) continue;
    const hallada = notasDebitoSiigo.find((d) => {
      if (usadas.has(d) || d.total == null) return false;
      if (nitSinDv(d.nit) !== nitSinDv(n.provider_nit)) return false;
      if (Math.abs(Math.abs(Number(d.total)) - Math.abs(Number(n.total))) > 1) return false;
      if (d.date && n.issue_date && Math.abs(Date.parse(d.date) - Date.parse(n.issue_date)) > 60 * DIA) return false;
      return true;
    });
    if (!hallada) continue;
    usadas.add(hallada);
    salida.push({ nota: n, siigo: { id: hallada.id, name: hallada.name } });
  }
  return salida;
}
