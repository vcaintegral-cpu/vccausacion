import { describe, expect, it } from "vitest";
import * as XLSX from "xlsx";
import { zipSync, strToU8 } from "fflate";
import { claveFactura, comprasDelToken, compacto, conciliar, documentosDelToken, leerTokenDian, nitSinDv, type Registrada } from "./conciliacion-dian";

// Token ficticio con el formato del reporte de la DIAN.
function tokenXlsx(filas: unknown[][]): Uint8Array {
  const enc = ["Tipo de documento", "CUFE/CUDE", "Folio", "Prefijo", "Divisa", "Forma de Pago", "Medio de Pago", "Fecha Emisión", "Fecha Recepción", "NIT Emisor", "Nombre Emisor", "NIT Receptor", "Nombre Receptor", "IVA", "Total", "Estado", "Grupo"];
  const ws = XLSX.utils.aoa_to_sheet([enc, ...filas]);
  const wb = XLSX.utils.book_new();
  XLSX.utils.book_append_sheet(wb, ws, "Rp_Doc_20261203_2126");
  return new Uint8Array(XLSX.write(wb, { type: "array", bookType: "xlsx" }));
}
const fila = (tipo: string, cufe: string, folio: string, prefijo: string, nitEmisor: string, nitReceptor: string, total: number, grupo: string) =>
  [tipo, cufe, folio, prefijo, "COP", "2", "10", "05-11-2026", "2026-11-05T10:00:00", nitEmisor, "PROVEEDOR " + nitEmisor, nitReceptor, "LED LIGHTS", total * 0.19 / 1.19, total, "Aprobado", grupo];

const MI_NIT = "900470166";
const filas = [
  fila("Factura electrónica", "AAA1", "100", "FE", "800111222", MI_NIT, 119000, "Recibido"),
  fila("Factura electrónica", "AAA2", "200", "FE", "800333444", MI_NIT, 238000, "Recibido"),
  fila("Factura electrónica", "AAA3", "300", "A", "800555666", MI_NIT, 59500, "Recibido"),
  fila("Nota de crédito electrónica", "AAA4", "7", "NC", "800111222", MI_NIT, 11900, "Recibido"),
  fila("Application response", "AAA5", "1", "", "800111222", MI_NIT, 0, "Recibido"),
  fila("Factura electrónica", "EMI1", "28000", "FEL", MI_NIT, "900999999", 500000, "Emitido"),
  fila("Nomina Individual", "NOM1", "1", "NI", MI_NIT, "1017000000", 1000000, "Emitido"),
];

describe("lectura del token", () => {
  it("lee las filas con sus columnas y normaliza fecha y NIT", () => {
    const l = leerTokenDian(tokenXlsx(filas));
    expect(l.advertencias).toEqual([]);
    expect(l.documentos).toHaveLength(7);
    expect(l.documentos[0]).toMatchObject({ cufe: "aaa1", folio: "100", prefijo: "FE", fecha: "2026-11-05", nitEmisor: "800111222", total: 119000 });
  });
  it("abre también el .xlsx dentro de un .zip (como se descarga)", () => {
    const zip = zipSync({ "token.xlsx": tokenXlsx(filas) });
    expect(leerTokenDian(zip).documentos).toHaveLength(7);
  });
  it("sin encabezado de CUFE avisa", () => {
    const ws = XLSX.utils.aoa_to_sheet([["a", "b"], [1, 2]]);
    const wb = XLSX.utils.book_new();
    XLSX.utils.book_append_sheet(wb, ws, "X");
    const l = leerTokenDian(new Uint8Array(XLSX.write(wb, { type: "array", bookType: "xlsx" })));
    expect(l.documentos).toEqual([]);
    expect(l.advertencias[0]).toContain("CUFE");
    void strToU8;
  });
  it("las compras son solo lo RECIBIDO por la empresa, sin acuses ni emitidos ni nómina", () => {
    const c = comprasDelToken(leerTokenDian(tokenXlsx(filas)).documentos, "900.470.166-4");
    expect(c.map((d) => [d.cufe, d.clase])).toEqual([["aaa1", "factura"], ["aaa2", "factura"], ["aaa3", "factura"], ["aaa4", "nota_credito"]]);
  });
});

describe("claves de factura", () => {
  it("compara sin ceros, símbolos ni DV", () => {
    expect(compacto("FEL-028266")).toBe("FEL28266");
    expect(compacto("fel28266")).toBe("FEL28266");
    expect(nitSinDv("900.470.166-4")).toBe("900470166");
    expect(claveFactura("800111222-1", "FE-0100")).toBe(claveFactura("800111222", "FE100"));
  });
});

describe("conciliar compras con Siigo y la herramienta", () => {
  const dian = comprasDelToken(leerTokenDian(tokenXlsx(filas)).documentos, MI_NIT);
  const reg = (o: Partial<Registrada>): Registrada => ({ origen: "siigo", nit: "800111222", factura: "FE-100", etiqueta: "FC-1-1", fecha: "2026-11-05", ...o });

  it("clasifica en Siigo, solo en la herramienta y faltantes", () => {
    const r = conciliar(dian, [
      reg({}), // AAA1 en Siigo
      reg({ origen: "herramienta", nit: "800333444", factura: "FE200", estado: "borrador", total: 238000, etiqueta: "FE-200" }), // AAA2 solo herramienta
    ]);
    expect(r.documentos.map((d) => d.estado)).toEqual(["en_siigo", "solo_herramienta", "faltante", "faltante"]);
    expect(r.resumen).toMatchObject({ dian: 4, enSiigo: 1, soloHerramienta: 1, faltantes: 2 });
  });
  it("detecta sobrantes del periodo (no están en el token) y no los de otros meses", () => {
    const r = conciliar(
      dian,
      [reg({}), reg({ nit: "811000000", factura: "ZZ9", etiqueta: "FC-1-9" }), reg({ nit: "811000001", factura: "ZZ8", fecha: "2026-10-02", etiqueta: "FC-1-8" })],
      { desde: "2026-11-01", hasta: "2026-11-30" },
    );
    expect(r.sobrantes.map((s) => s.factura)).toEqual(["ZZ9"]);
  });
  it("detecta la misma factura registrada dos veces en Siigo", () => {
    const r = conciliar(dian, [reg({ etiqueta: "FC-1-1" }), reg({ etiqueta: "FC-1-2" })]);
    expect(r.duplicadas).toHaveLength(1);
    expect(r.duplicadas[0]).toMatchObject({ origen: "siigo" });
    expect(r.duplicadas[0]!.registros.map((x) => x.etiqueta)).toEqual(["FC-1-1", "FC-1-2"]);
  });
  it("un borrador de la herramienta cuya factura ya está en Siigo se señala", () => {
    const r = conciliar(dian, [reg({}), reg({ origen: "herramienta", estado: "borrador", etiqueta: "FE-100" })]);
    expect(r.documentos[0]!.estado).toBe("en_siigo");
    expect(r.borradoresYaEnSiigo.map((b) => b.etiqueta)).toEqual(["FE-100"]);
  });
  it("cruza por CUFE aunque el número se haya escrito distinto, y marca diferencia de total en la herramienta", () => {
    const r = conciliar(dian, [reg({ origen: "herramienta", nit: "800333444", factura: "OTRO-NUMERO", cufe: "AAA2", estado: "borrador", total: 230000 })]);
    expect(r.documentos[1]!.estado).toBe("solo_herramienta");
    expect(r.documentos[1]!.diferenciaTotal).toBe(-8000);
  });
});

describe("notas crédito de proveedor registradas como nota débito (ND) y ventas", () => {
  const filasNc = [
    fila("Nota de crédito electrónica", "NC01", "6839", "LYNA", "890921335", MI_NIT, 405627.68, "Recibido"),
    fila("Factura electrónica", "V1", "28270", "FEL", MI_NIT, "901758820", 2248600, "Emitido"),
    fila("Nota de crédito electrónica", "V2", "900", "NCE", MI_NIT, "901758820", 100000, "Emitido"),
  ];
  const docs = leerTokenDian(tokenXlsx(filasNc)).documentos;
  const reg = (o: Partial<Registrada>): Registrada => ({ origen: "siigo", nit: "890921335", factura: "", etiqueta: "ND-1-45", fecha: "2026-11-13", ...o });

  it("la nota crédito se reconoce por tercero y valor aunque la ND no traiga el número de la nota", () => {
    const compras = comprasDelToken(docs, MI_NIT);
    expect(compras.map((d) => d.clase)).toEqual(["nota_credito"]);
    const r = conciliar(compras, [reg({ esNota: true, total: 405627.68 })]);
    expect(r.documentos[0]!.estado).toBe("en_siigo");
    expect(r.documentos[0]!.siigo[0]!.etiqueta).toBe("ND-1-45");
  });
  it("no la da por registrada si el valor o el tercero no coinciden", () => {
    const compras = comprasDelToken(docs, MI_NIT);
    expect(conciliar(compras, [reg({ esNota: true, total: 100000 })]).documentos[0]!.estado).toBe("faltante");
    expect(conciliar(compras, [reg({ esNota: true, total: 405627.68, nit: "800000000" })]).documentos[0]!.estado).toBe("faltante");
    expect(conciliar(compras, [reg({ esNota: false, total: 405627.68 })]).documentos[0]!.estado).toBe("faltante");
  });
  it("la misma factura en la API de Siigo y en la herramienta (ya enviada) no cuenta como duplicada", () => {
    const compras = comprasDelToken(leerTokenDian(tokenXlsx(filas)).documentos, MI_NIT);
    const base: Registrada = { origen: "siigo", nit: "800111222", factura: "FE-100", etiqueta: "x", fecha: "2026-11-05" };
    const r = conciliar(compras, [{ ...base, fuente: "api", etiqueta: "FC-1-1" }, { ...base, fuente: "app", etiqueta: "FE-100" }]);
    expect(r.duplicadas).toEqual([]);
  });
  it("ventas: toma lo EMITIDO por la empresa y cruza por CUFE", () => {
    const ventas = documentosDelToken(docs, MI_NIT, "ventas");
    expect(ventas.map((d) => [d.cufe, d.clase])).toEqual([["v1", "factura"], ["v2", "nota_credito"]]);
    const r = conciliar(
      ventas,
      [{ origen: "siigo", fuente: "api", nit: "901758820", factura: "FEL28270", cufe: "V1", etiqueta: "FV-1-500", total: 2248600, fecha: "2026-11-30" }],
      undefined,
      "ventas",
    );
    expect(r.documentos.map((d) => d.estado)).toEqual(["en_siigo", "faltante"]);
  });
});
