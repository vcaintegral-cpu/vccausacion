// Conciliación de las COMPRAS del mes contra el token de la DIAN («Reporte de documentos electrónicos»,
// hoja Rp_Doc_…): qué documentos recibidos de la DIAN están registrados (en Siigo o solo en la herramienta), cuáles
// faltan, cuáles sobran y cuáles están duplicados. El token trae además «Application response» (acuses/eventos de la
// DIAN, no son compras), documentos emitidos y nómina electrónica: se ignoran.
import { unzipSync } from "fflate";
import * as XLSX from "xlsx";

export type DocDian = {
  grupo: string;
  tipo: string;
  cufe: string;
  prefijo: string;
  folio: string;
  fecha: string | null;
  nitEmisor: string;
  nombreEmisor: string;
  nitReceptor: string;
  iva: number;
  total: number;
  estado: string;
};

const sinTildes = (s: unknown) =>
  String(s ?? "").normalize("NFD").replace(/[̀-ͯ]/g, "").toLowerCase().replace(/[^a-z0-9]+/g, " ").trim();

export const nitSinDv = (nit: unknown): string => {
  const t = String(nit ?? "").trim();
  const base = /^\d[\d.]*-\d$/.test(t) ? t.split("-")[0]! : t;
  return base.replace(/\D/g, "");
};

/** Número comparable: sin símbolos, mayúsculas y sin ceros a la izquierda del consecutivo («FEL028266» = «FEL28266»). */
export function compacto(factura: unknown): string {
  const t = String(factura ?? "").toUpperCase().replace(/[^A-Z0-9]/g, "");
  const m = /^([A-Z]*)0*(\d+)$/.exec(t);
  return m ? `${m[1]}${m[2]}` : t;
}

export const claveFactura = (nit: unknown, factura: unknown) => `${nitSinDv(nit)}|${compacto(factura)}`;

function fechaIso(v: unknown): string | null {
  if (v instanceof Date && !Number.isNaN(v.getTime())) return v.toISOString().slice(0, 10);
  const t = String(v ?? "").trim();
  let m = /^(\d{4})-(\d{2})-(\d{2})/.exec(t);
  if (m) return `${m[1]}-${m[2]}-${m[3]}`;
  m = /^(\d{2})[-/](\d{2})[-/](\d{4})/.exec(t);
  if (m) return `${m[3]}-${m[2]}-${m[1]}`;
  return null;
}

const numero = (v: unknown) => {
  const n = typeof v === "number" ? v : Number(String(v ?? "").replace(/[^0-9.-]/g, ""));
  return Number.isFinite(n) ? n : 0;
};

/** Bytes del libro de Excel: si es un ZIP que contiene un .xlsx (el token se descarga así) se abre ese archivo. */
function bytesDelLibro(bytes: Uint8Array): Uint8Array {
  if (bytes[0] === 0x50 && bytes[1] === 0x4b) {
    try {
      const archivos = unzipSync(bytes);
      const xlsx = Object.keys(archivos).find((n) => /\.xlsx$/i.test(n) && !n.startsWith("__MACOSX"));
      if (xlsx) return archivos[xlsx]!;
    } catch {
      /* es el propio .xlsx */
    }
  }
  return bytes;
}

export type LecturaToken = { documentos: DocDian[]; advertencias: string[] };

export function leerTokenDian(entrada: Uint8Array | ArrayBuffer): LecturaToken {
  const bytes = entrada instanceof Uint8Array ? entrada : new Uint8Array(entrada);
  const wb = XLSX.read(bytesDelLibro(bytes), { type: "array", cellDates: true });
  const advertencias: string[] = [];
  const hoja = wb.SheetNames.find((n) => /^rp doc|^rp_doc/i.test(n.replace(/_/g, " "))) ?? wb.SheetNames[0];
  if (!hoja) return { documentos: [], advertencias: ["El libro no tiene hojas."] };
  const filas = XLSX.utils.sheet_to_json<unknown[]>(wb.Sheets[hoja]!, { header: 1, raw: true, defval: null });
  const iEnc = filas.findIndex((f) => (f ?? []).some((c) => sinTildes(c) === "cufe cude"));
  if (iEnc < 0) return { documentos: [], advertencias: ["No se encontró el encabezado del token (CUFE/CUDE)."] };
  const cols = (filas[iEnc] ?? []).map(sinTildes);
  const col = (...nombres: string[]) => nombres.map((n) => cols.indexOf(n)).find((i) => i >= 0) ?? -1;
  const idx = {
    tipo: col("tipo de documento"),
    cufe: col("cufe cude"),
    folio: col("folio"),
    prefijo: col("prefijo"),
    fecha: col("fecha emision"),
    nitEmisor: col("nit emisor"),
    nombreEmisor: col("nombre emisor"),
    nitReceptor: col("nit receptor"),
    iva: col("iva"),
    total: col("total"),
    estado: col("estado"),
    grupo: col("grupo"),
  };
  for (const [k, i] of Object.entries(idx)) if (i < 0) advertencias.push(`Falta la columna «${k}» en el token.`);
  const documentos: DocDian[] = [];
  for (const f of filas.slice(iEnc + 1)) {
    if (!f || !f.some((c) => c != null && String(c).trim() !== "")) continue;
    const v = (i: number) => (i >= 0 ? f[i] : null);
    const cufe = String(v(idx.cufe) ?? "").trim().toLowerCase();
    if (!cufe) continue;
    documentos.push({
      grupo: String(v(idx.grupo) ?? "").trim(),
      tipo: String(v(idx.tipo) ?? "").trim(),
      cufe,
      prefijo: String(v(idx.prefijo) ?? "").trim(),
      folio: String(v(idx.folio) ?? "").trim(),
      fecha: fechaIso(v(idx.fecha)),
      nitEmisor: nitSinDv(v(idx.nitEmisor)),
      nombreEmisor: String(v(idx.nombreEmisor) ?? "").trim(),
      nitReceptor: nitSinDv(v(idx.nitReceptor)),
      iva: numero(v(idx.iva)),
      total: numero(v(idx.total)),
      estado: String(v(idx.estado) ?? "").trim(),
    });
  }
  return { documentos, advertencias };
}

export type TipoCompra = "factura" | "nota_credito" | "nota_debito" | "documento_equivalente";
export type Sentido = "compras" | "ventas";

/**
 * Documentos del token de la empresa: «compras» = RECIBIDOS por la empresa; «ventas» = EMITIDOS por la empresa.
 * Sin acuses/eventos («Application response»), nómina electrónica ni otros tipos.
 */
export function documentosDelToken(
  docs: DocDian[],
  nitEmpresa: string,
  sentido: Sentido = "compras",
): Array<DocDian & { clase: TipoCompra }> {
  const miNit = nitSinDv(nitEmpresa);
  const out: Array<DocDian & { clase: TipoCompra }> = [];
  for (const d of docs) {
    if (sentido === "compras") {
      if (!/^recibid/i.test(d.grupo)) continue;
      if (miNit && d.nitReceptor && d.nitReceptor !== miNit) continue;
    } else {
      if (!/^emitid/i.test(d.grupo)) continue;
      if (miNit && d.nitEmisor && d.nitEmisor !== miNit) continue;
    }
    const t = sinTildes(d.tipo);
    let clase: TipoCompra | null = null;
    if (t.startsWith("nota de credito")) clase = "nota_credito";
    else if (t.startsWith("nota de debito")) clase = "nota_debito";
    else if (t.startsWith("documento equivalente")) clase = "documento_equivalente";
    else if (t.startsWith("factura")) clase = "factura";
    if (clase) out.push({ ...d, clase });
  }
  return out;
}

/** Compras del mes en el token: documentos RECIBIDOS por la empresa. */
export const comprasDelToken = (docs: DocDian[], nitEmpresa: string) => documentosDelToken(docs, nitEmpresa, "compras");

export type Registrada = {
  origen: "siigo" | "herramienta";
  nit: string;
  /** Número de la factura del proveedor (prefijo + consecutivo). */
  factura: string;
  cufe?: string | null;
  fecha?: string | null;
  total?: number | null;
  etiqueta: string;
  id?: string;
  estado?: string;
  /** De dónde se leyó: la API de Siigo o la base de la herramienta (los duplicados se buscan dentro de cada fuente). */
  fuente?: "api" | "app";
  /** Nota débito/crédito registrada en Siigo (las notas crédito de proveedor se registran como ND). */
  esNota?: boolean;
};

export type ResultadoDocumento = {
  doc: DocDian & { clase: TipoCompra };
  estado: "en_siigo" | "solo_herramienta" | "faltante";
  siigo: Registrada[];
  herramienta: Registrada[];
  /** Diferencia de total contra la herramienta (si la hay y supera $1). */
  diferenciaTotal: number | null;
};

export type ResultadoConciliacion = {
  documentos: ResultadoDocumento[];
  /** Registradas (Siigo o herramienta) del periodo que no están en el token. */
  sobrantes: Registrada[];
  /** La misma factura registrada más de una vez en el mismo origen. */
  duplicadas: Array<{ origen: "siigo" | "herramienta"; clave: string; registros: Registrada[] }>;
  /** Borradores de la herramienta cuya factura ya está registrada en Siigo. */
  borradoresYaEnSiigo: Registrada[];
  resumen: {
    dian: number;
    enSiigo: number;
    soloHerramienta: number;
    faltantes: number;
    sobrantes: number;
    duplicadas: number;
    borradoresYaEnSiigo: number;
  };
};

export function conciliar(
  dian: Array<DocDian & { clase: TipoCompra }>,
  registradas: Registrada[],
  periodo?: { desde: string; hasta: string },
  sentido: Sentido = "compras",
): ResultadoConciliacion {
  // El tercero del documento: el emisor en las compras, el receptor (cliente) en las ventas.
  const tercero = (d: DocDian) => (sentido === "ventas" ? d.nitReceptor : d.nitEmisor);
  const porClave = new Map<string, Registrada[]>();
  const porCufe = new Map<string, Registrada[]>();
  const meter = (m: Map<string, Registrada[]>, k: string, r: Registrada) => m.set(k, [...(m.get(k) ?? []), r]);
  for (const r of registradas) {
    meter(porClave, claveFactura(r.nit, r.factura), r);
    if (r.cufe) meter(porCufe, r.cufe.trim().toLowerCase(), r);
  }
  const usadas = new Set<Registrada>();
  const documentos: ResultadoDocumento[] = dian.map((doc) => {
    const candidatas = [
      ...(porCufe.get(doc.cufe) ?? []),
      ...(porClave.get(claveFactura(tercero(doc), `${doc.prefijo}${doc.folio}`)) ?? []),
    ];
    // Nota crédito de proveedor: en Siigo se registra como nota DÉBITO (ND) sin el número de la nota del proveedor;
    // se reconoce por el mismo tercero, el mismo valor (±$1) y una fecha cercana (±60 días).
    if (!candidatas.length && doc.clase === "nota_credito") {
      for (const r of registradas) {
        if (!r.esNota || usadas.has(r) || nitSinDv(r.nit) !== tercero(doc)) continue;
        if (r.total == null || Math.abs(Math.abs(Number(r.total)) - doc.total) > 1) continue;
        if (r.fecha && doc.fecha && Math.abs(Date.parse(r.fecha) - Date.parse(doc.fecha)) > 60 * 86_400_000) continue;
        candidatas.push(r);
        break;
      }
    }
    const unicas = [...new Set(candidatas)];
    unicas.forEach((r) => usadas.add(r));
    const siigo = unicas.filter((r) => r.origen === "siigo");
    const herramienta = unicas.filter((r) => r.origen === "herramienta");
    const estado = siigo.length ? "en_siigo" : herramienta.length ? "solo_herramienta" : "faltante";
    const h = herramienta[0];
    const dif = h?.total != null && Math.abs(Number(h.total) - doc.total) > 1 ? Number(h.total) - doc.total : null;
    return { doc, estado, siigo, herramienta, diferenciaTotal: dif };
  });
  const dentro = (r: Registrada) =>
    !periodo || !r.fecha || (r.fecha >= periodo.desde && r.fecha <= periodo.hasta);
  const sobrantes = registradas.filter((r) => !usadas.has(r) && dentro(r));
  const duplicadas: ResultadoConciliacion["duplicadas"] = [];
  for (const origen of ["siigo", "herramienta"] as const) {
    const grupos = new Map<string, Registrada[]>();
    // Por fuente: una factura de la herramienta que ya está en Siigo aparece una vez en la base y otra en la API.
    const fuente = (r: Registrada) => (r.fuente ? (r.fuente === "api" ? "siigo" : "herramienta") : r.origen);
    for (const r of registradas.filter((x) => fuente(x) === origen)) meter(grupos, claveFactura(r.nit, r.factura), r);
    for (const [clave, registros] of grupos)
      if (registros.length > 1 && clave.split("|")[1]) duplicadas.push({ origen, clave, registros });
  }
  const borradoresYaEnSiigo = documentos
    .filter((d) => d.siigo.length > 0)
    .flatMap((d) => d.herramienta.filter((h) => h.estado === "borrador" || h.estado === "error"));
  return {
    documentos,
    sobrantes,
    duplicadas,
    borradoresYaEnSiigo,
    resumen: {
      dian: documentos.length,
      enSiigo: documentos.filter((d) => d.estado === "en_siigo").length,
      soloHerramienta: documentos.filter((d) => d.estado === "solo_herramienta").length,
      faltantes: documentos.filter((d) => d.estado === "faltante").length,
      sobrantes: sobrantes.length,
      duplicadas: duplicadas.length,
      borradoresYaEnSiigo: borradoresYaEnSiigo.length,
    },
  };
}
