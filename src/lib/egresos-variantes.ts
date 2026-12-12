/**
 * Variantes de un recibo de pago (RP) para encontrar qué dato rechaza Siigo cuando responde
 * 500 «unhandled_error» sin decir el campo. Cada variante cambia UNA cosa del recibo que ya
 * se había enviado; se prueban en orden sobre un solo recibo y se detiene en la primera que
 * Siigo acepte (esa queda como el recibo real, así que no se duplica nada).
 */

/** Datos del pago que no están en el recibo pero sirven para armar variantes. */
export type ContextoVariantes = {
  /** Forma de pago de Siigo del origen (p. ej. «Caja») que usa el recibo manual de Siigo. */
  paymentTypeId?: string | number | null;
  /** Cuenta contable del banco o caja que el recibo detallado acredita como renglón. */
  cuentaBanco?: string | null;
};

export type VarianteRecibo = {
  clave: string;
  etiqueta: string;
  /** Devuelve el payload modificado, o null si la variante no aplica a este recibo. */
  aplicar: (payload: Record<string, unknown>, ctx: ContextoVariantes) => Record<string, unknown> | null;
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


/**
 * Recibo detallado «como lo arma la pantalla de Siigo»: solo los débitos como renglones y el banco
 * o la caja como forma de pago (`payment`), no como renglón de crédito. Así quedó el RP manual
 * que Siigo sí aceptó para el mismo tercero.
 */
function comoSiigo(
  p: Record<string, unknown>,
  ctx: ContextoVariantes,
  conVencimiento: boolean,
): Record<string, unknown> | null {
  if (p["type"] !== "Detailed" || p["payment"] || ctx.paymentTypeId == null || !ctx.cuentaBanco)
    return null;
  const r = clonar(p);
  const items = itemsDe(r);
  const bancos = items.filter((i) => {
    const a = i["account"] as { code?: string; movement?: string } | undefined;
    return a?.movement === "Credit" && a.code === ctx.cuentaBanco && !("due" in i);
  });
  if (bancos.length !== 1) return null;
  const valor = Number(bancos[0]!["value"]);
  r["items"] = items.filter((i) => i !== bancos[0]);
  r["payment"] = {
    id: Number(ctx.paymentTypeId),
    value: valor,
    ...(conVencimiento ? { due_date: String(r["date"] ?? "") } : {}),
  };
  return r;
}

export const VARIANTES_RECIBO: VarianteRecibo[] = [
  {
    clave: "tal_cual",
    etiqueta: "Tal cual (reintento exacto)",
    aplicar: (p) => clonar(p),
  },
  {
    clave: "como_siigo",
    etiqueta: "Como el RP manual de Siigo: el banco o la caja como forma de pago, no como renglón de crédito",
    aplicar: (p, ctx) => comoSiigo(p, ctx, false),
  },
  {
    clave: "como_siigo_venc",
    etiqueta: "Como el RP manual de Siigo, con la fecha de vencimiento del pago (payment.due_date)",
    aplicar: (p, ctx) => comoSiigo(p, ctx, true),
  },
  {
    clave: "pago_venc",
    etiqueta: "Forma de pago con fecha de vencimiento (payment.due_date)",
    aplicar: (p) => {
      const pay = p["payment"] as Record<string, unknown> | undefined;
      if (!pay || "due_date" in pay) return null;
      const r = clonar(p);
      (r["payment"] as Record<string, unknown>)["due_date"] = String(r["date"] ?? "");
      return r;
    },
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
  ctx: ContextoVariantes = {},
): Array<{ clave: string; etiqueta: string; payload: Record<string, unknown> }> {
  const vistos = new Set<string>();
  const salida: Array<{ clave: string; etiqueta: string; payload: Record<string, unknown> }> = [];
  for (const v of VARIANTES_RECIBO) {
    const r = v.aplicar(payload, ctx);
    if (!r) continue;
    const huella = JSON.stringify(r);
    if (vistos.has(huella)) continue;
    vistos.add(huella);
    salida.push({ clave: v.clave, etiqueta: v.etiqueta, payload: r });
  }
  return salida;
}
