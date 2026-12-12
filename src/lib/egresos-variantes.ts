/**
 * Variantes de un recibo de pago (RP) para encontrar qué dato rechaza Siigo cuando responde
 * 500 «unhandled_error» sin decir el campo. Cada variante cambia UNA cosa del recibo que ya
 * se había enviado; se prueban en orden sobre un solo recibo y se detiene en la primera que
 * Siigo acepte (esa queda como el recibo real, así que no se duplica nada).
 */

export type VarianteRecibo = {
  clave: string;
  etiqueta: string;
  /** Devuelve el payload modificado, o null si la variante no aplica a este recibo. */
  aplicar: (payload: Record<string, unknown>) => Record<string, unknown> | null;
};

type Item = Record<string, unknown>;

const clonar = <T,>(o: T): T => JSON.parse(JSON.stringify(o)) as T;

/** Solo ASCII imprimible: sin tildes, sin «·» y sin símbolos raros. */
export function soloAscii(t: string): string {
  return t
    .normalize("NFD")
    .replace(/[̀-ͯ]/g, "")
    .replace(/·/g, "-")
    .replace(/[^A-Za-z0-9 .,\-/:#]/g, " ")
    .replace(/\s+/g, " ")
    .trim();
}

const itemsDe = (p: Record<string, unknown>): Item[] =>
  Array.isArray(p["items"]) ? (p["items"] as Item[]) : [];

export const VARIANTES_RECIBO: VarianteRecibo[] = [
  {
    clave: "tal_cual",
    etiqueta: "Tal cual (reintento exacto)",
    aplicar: (p) => clonar(p),
  },
  {
    clave: "sin_ref",
    etiqueta: "Observaciones sin la referencia «· Ref …»",
    aplicar: (p) => {
      const o = typeof p["observations"] === "string" ? p["observations"] : "";
      const sin = o.replace(/\s*·?\s*Ref G?[0-9a-f]{8}\s*$/i, "").trim();
      if (!o || sin === o) return null;
      const r = clonar(p);
      r["observations"] = sin;
      return r;
    },
  },
  {
    clave: "obs_ascii",
    etiqueta: "Observaciones solo con letras, números y signos simples (sin tildes ni «·»)",
    aplicar: (p) => {
      const o = typeof p["observations"] === "string" ? p["observations"] : "";
      const a = soloAscii(o);
      if (!o || a === o) return null;
      const r = clonar(p);
      r["observations"] = a;
      return r;
    },
  },
  {
    clave: "sin_obs",
    etiqueta: "Sin observaciones",
    aplicar: (p) => {
      if (typeof p["observations"] !== "string") return null;
      const r = clonar(p);
      delete r["observations"];
      return r;
    },
  },
  {
    clave: "desc_ascii",
    etiqueta: "Descripciones de los renglones solo con letras, números y signos simples",
    aplicar: (p) => {
      const r = clonar(p);
      let cambio = false;
      for (const i of itemsDe(r)) {
        if (typeof i["description"] !== "string") continue;
        const a = soloAscii(i["description"]);
        if (a !== i["description"]) {
          i["description"] = a || "Pago";
          cambio = true;
        }
      }
      return cambio ? r : null;
    },
  },
  {
    clave: "sin_desc",
    etiqueta: "Sin descripción en los renglones",
    aplicar: (p) => {
      const r = clonar(p);
      let cambio = false;
      for (const i of itemsDe(r))
        if ("description" in i) {
          delete i["description"];
          cambio = true;
        }
      return cambio ? r : null;
    },
  },
  {
    clave: "sin_sucursal",
    etiqueta: "Tercero sin sucursal (branch_office)",
    aplicar: (p) => {
      const s = p["supplier"] as Record<string, unknown> | undefined;
      if (!s || !("branch_office" in s)) return null;
      const r = clonar(p);
      delete (r["supplier"] as Record<string, unknown>)["branch_office"];
      return r;
    },
  },
  {
    clave: "sin_venc",
    etiqueta: "Renglones sin la fecha de vencimiento de la factura (due.date)",
    aplicar: (p) => {
      const r = clonar(p);
      let cambio = false;
      for (const i of itemsDe(r)) {
        const due = i["due"] as Record<string, unknown> | undefined;
        if (due && "date" in due) {
          delete due["date"];
          cambio = true;
        }
      }
      return cambio ? r : null;
    },
  },
  {
    clave: "minimo",
    etiqueta: "Mínimo: sin observaciones, sin descripciones y sin sucursal",
    aplicar: (p) => {
      const r = clonar(p);
      delete r["observations"];
      for (const i of itemsDe(r)) delete i["description"];
      const s = r["supplier"] as Record<string, unknown> | undefined;
      if (s) delete s["branch_office"];
      return r;
    },
  },
];

/** Variantes que aplican a este recibo (sin repetir payloads idénticos). */
export function variantesDe(
  payload: Record<string, unknown>,
): Array<{ clave: string; etiqueta: string; payload: Record<string, unknown> }> {
  const vistos = new Set<string>();
  const salida: Array<{ clave: string; etiqueta: string; payload: Record<string, unknown> }> = [];
  for (const v of VARIANTES_RECIBO) {
    const r = v.aplicar(payload);
    if (!r) continue;
    const huella = JSON.stringify(r);
    if (vistos.has(huella)) continue;
    vistos.add(huella);
    salida.push({ clave: v.clave, etiqueta: v.etiqueta, payload: r });
  }
  return salida;
}
