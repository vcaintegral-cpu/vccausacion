import { describe, expect, it } from "vitest";

import {
  abonoEnOrden,
  claveFamilia,
  cruceFacturasPorValor,
  nitPorNombrePersona,
  patronConcepto,
  personaDeSeguridadSocial,
  proponerEgreso,
  type Contexto,
  type CuentaPorPagar,
  type MovimientoPago,
} from "./egresos";

// Datos ficticios.
const mov = (p: Partial<MovimientoPago>): MovimientoPago => ({
  clave: "k",
  fila: 1,
  fecha: "2026-11-10",
  descripcion: "PAGO",
  tercero: null,
  terceroNit: null,
  valor: 100000,
  cuenta: "CORRIENTE",
  relacion: null,
  aplicacion: null,
  observaciones: null,
  referencia: null,
  ...p,
});
const cxpDe = (
  consecutive: number,
  balance: number,
  nit: string,
  nombre: string,
  vence: string,
  factura: string,
): CuentaPorPagar => ({
  prefix: "FC-1",
  consecutive,
  quote: 1,
  dueDate: vence,
  balance,
  providerNit: nit,
  providerName: nombre,
  facturaProveedor: factura,
});
const ctx = (p: Partial<Contexto> = {}): Contexto => ({
  cxp: [
    cxpDe(1, 500000, "70111001", "CLAUDIA ROJAS PEREZ", "2026-10-01", "CR-1"),
    cxpDe(2, 300000, "70111001", "CLAUDIA ROJAS PEREZ", "2026-11-01", "CR-2"),
    cxpDe(3, 200000, "70222002", "IVAN DARIO LOPEZ", "2026-10-15", "IL-9"),
    cxpDe(4, 392725, "900111222", "PINTURAS DEL VALLE S.A.S.", "2026-10-01", "FE-7003"),
    cxpDe(5, 2488025, "900111222", "PINTURAS DEL VALLE S.A.S.", "2026-10-03", "FE-7009"),
  ],
  causadas: [],
  terceros: [
    { nit: "900111222", nombre: "PINTURAS DEL VALLE S.A.S." },
    { nit: "1001", nombre: "MIGUEL ANGEL POSADA RIOS" },
    { nit: "1002", nombre: "PAOLA ANDREA ESCOBAR GOMEZ" },
    { nit: "1003", nombre: "CARLOS MARIO HERNANDEZ" },
    { nit: "1004", nombre: "FELIX ENRIQUE SANCHEZ" },
    { nit: "830078512", nombre: "ACH COLOMBIA S.A." },
  ],
  bancos: [{ patron: "CORRIENTE", cuenta_banco: "11100501", payment_type_id: "5638" }],
  conceptos: [],
  precedente: null,
  ...p,
});

describe("nómina con el nombre cortado por el banco", () => {
  const terceros = ctx().terceros;
  it("completa el nombre cortado en la última palabra", () => {
    expect(nitPorNombrePersona("MIGUEL ANGEL PO", terceros)).toBe("1001");
    expect(nitPorNombrePersona("Paola Andrea Es", terceros)).toBe("1002");
    expect(nitPorNombrePersona("Felix Enrique S", terceros)).toBe("1004");
  });
  it("si hay dos posibles no adivina", () => {
    const dos = [...terceros, { nit: "1005", nombre: "PAOLA ANDREA ESTRADA RUIZ" }];
    expect(nitPorNombrePersona("Paola Andrea Es", dos)).toBeNull();
  });
  it("el tercero del pago sale del nombre y no de un NIT guardado de otra propuesta", () => {
    const p = proponerEgreso(
      mov({ descripcion: "PAGO A NOMIN MIGUEL ANGEL PO", relacion: "NOM. 1Q NOVIEMBRE" }),
      ctx(),
    );
    expect(p.terceroNit).toBe("1001");
  });
  it("sin coincidencia pide el tercero (no usa el de otro empleado)", () => {
    const p = proponerEgreso(
      mov({ descripcion: "PAGO A NOMIN ZULMA INES QU", relacion: "NOM. 1Q NOVIEMBRE" }),
      ctx(),
    );
    expect(p.terceroNit).toBeNull();
    expect(p.listo).toBe(false);
  });
});

describe("seguridad social de una persona", () => {
  it("reconoce «SS DOÑA CLAUDIA» y «SS DON IVAN», no la planilla de la empresa", () => {
    expect(personaDeSeguridadSocial("SS DOÑA CLAUDIA")).toEqual({ nombre: "CLAUDIA", tratamiento: true });
    expect(personaDeSeguridadSocial("SS DON IVAN")).toEqual({ nombre: "IVAN", tratamiento: true });
    expect(personaDeSeguridadSocial("SS CUS: 807454511")).toBeNull();
    expect(personaDeSeguridadSocial("SS NOVIEMBRE")).toBeNull();
    expect(personaDeSeguridadSocial("SS PLANILLA")).toBeNull();
    expect(personaDeSeguridadSocial("SS 1Q NOVIEMBRE")).toBeNull();
  });
  it("cada persona tiene su propia regla aprendida", () => {
    expect(patronConcepto({ relacion: "SS DOÑA CLAUDIA", descripcion: "PAGO PSE SOI ACH" })).toBe(
      "ss_persona:CLAUDIA",
    );
    expect(patronConcepto({ relacion: "SS DON IVAN", descripcion: "PAGO PSE SOI ACH" })).toBe(
      "ss_persona:IVAN",
    );
  });
  it("se abona a las cuentas por pagar de la persona, la más antigua primero", () => {
    const p = proponerEgreso(
      mov({ descripcion: "PAGO PSE SOI ACH", relacion: "SS DOÑA CLAUDIA", valor: 750000 }),
      ctx(),
    );
    expect(p.tipo).toBe("pago_facturas");
    expect(p.terceroNit).toBe("70111001");
    expect(p.items.map((i) => [i.consecutive, i.valor])).toEqual([
      [1, 500000],
      [2, 250000],
    ]);
    expect(p.listo).toBe(true);
    expect(p.cuentas).toEqual([]);
  });
  it("sin la cuenta de anticipos, un excedente queda por revisar", () => {
    const p = proponerEgreso(
      mov({ descripcion: "PAGO PSE SOI ACH", relacion: "SS DOÑA CLAUDIA", valor: 900000 }),
      ctx(),
    );
    expect(p.listo).toBe(false);
    expect(p.motivos.join(" ")).toMatch(/anticipos/);
  });
  it("con la cuenta de anticipos, el excedente va como anticipo", () => {
    const p = proponerEgreso(
      mov({ descripcion: "PAGO PSE SOI ACH", relacion: "SS DOÑA CLAUDIA", valor: 900000 }),
      ctx({ ajustes: { debito: "539595", credito: "429595", cxp: "22050501", tope: 1000, anticipo: "13300501" } }),
    );
    expect(p.anticipo?.valor).toBe(100000);
    expect(p.listo).toBe(true);
  });
  it("persona sin cuentas por pagar: anticipo, no 2370", () => {
    const p = proponerEgreso(
      mov({ descripcion: "PAGO PSE SOI ACH", relacion: "SS DON IVAN", valor: 100000 }),
      ctx({ cxp: ctx().cxp.filter((c) => c.providerNit !== "70222002") }),
    );
    expect(p.tipo).toBe("pago_facturas");
    expect(p.listo).toBe(false);
    expect(p.cuentas).toEqual([]);
    expect(p.motivos.join(" ")).toMatch(/no va a 2370/);
  });
  it("la planilla de la empresa sigue yendo a seguridad social (2370)", () => {
    const p = proponerEgreso(
      mov({ descripcion: "PAGO PSE SOI ACH", relacion: "SS CUS: 807454511", valor: 100000 }),
      ctx({ cuentasConcepto: { seguridad_social: "23700501" } }),
    );
    expect(p.tipo).toBe("detallado");
    expect(p.cuentas.find((c) => c.movimiento === "Debit")?.code).toBe("23700501");
  });
});

describe("cruce por valor con las cuentas por pagar", () => {
  const nit = "900111222";
  it("una factura con el mismo saldo que el pago", () => {
    const r = cruceFacturasPorValor(ctx().cxp, nit, 392725);
    expect(r?.items.map((i) => i.consecutive)).toEqual([4]);
  });
  it("las facturas más antiguas que suman el pago", () => {
    const r = cruceFacturasPorValor(ctx().cxp, nit, 2880750);
    expect(r?.items.map((i) => i.consecutive)).toEqual([4, 5]);
  });
  it("sin coincidencia exacta no inventa", () => {
    expect(cruceFacturasPorValor(ctx().cxp, nit, 1234567)).toBeNull();
  });
  it("el pago de un proveedor por el saldo de su factura queda cruzado y listo", () => {
    const p = proponerEgreso(
      mov({ tercero: "PINTURAS DEL VALLE S.A.S.", valor: 392725, relacion: null }),
      ctx(),
    );
    expect(p.tipo).toBe("pago_facturas");
    expect(p.items).toHaveLength(1);
    expect(p.listo).toBe(true);
  });
  it("un concepto como nómina nunca se cruza por valor", () => {
    const p = proponerEgreso(
      mov({ tercero: "PINTURAS DEL VALLE S.A.S.", valor: 392725, relacion: "NOMINA" }),
      ctx(),
    );
    expect(p.tipo).not.toBe("pago_facturas");
  });
  it("abonoEnOrden aplica lo que alcance", () => {
    const r = abonoEnOrden(ctx().cxp, "70111001", 600000);
    expect(r.items.map((i) => i.valor)).toEqual([500000, 100000]);
    expect(r.resto).toBe(0);
  });
});

import * as XLSX from "xlsx";
import { leerConsolidadoPagos } from "./lector-consolidado-pagos";
import { proveedorDeDescripcion, tercerosPorNombreCortado } from "./egresos";

describe("proveedor escrito en la descripción del banco", () => {
  it("reconoce «PAGO A PROVE …» y «PAGO PSE …» (menos DIAN y operadores de seguridad social)", () => {
    expect(proveedorDeDescripcion("PAGO A PROVE El fortin")).toBe("EL FORTIN");
    expect(proveedorDeDescripcion("PAGO A PROV SUMINISTROS ELEC S")).toBe("SUMINISTROS ELEC S");
    expect(proveedorDeDescripcion("PAGO PSE DHL EXPRESS COLOMBI")).toBe("DHL EXPRESS COLOMBI");
    expect(proveedorDeDescripcion("PAGO PSE DIAN PSE")).toBeNull();
    expect(proveedorDeDescripcion("PAGO PSE SOI ACH")).toBeNull();
    expect(proveedorDeDescripcion("PAGO PSE ENLACE OPERATIVO S")).toBeNull();
    expect(proveedorDeDescripcion("PARQUEADERO")).toBeNull();
  });
  it("completa el nombre cortado por el comienzo del nombre", () => {
    const t = [
      { nit: "900500001", nombre: "IMPORTACIONES ROGELIO RUEDA S.A.S" },
      { nit: "900500002", nombre: "SOLUCIONES DE PINTURA SAS" },
      { nit: "900500003", nombre: "SOLUCIONES DE PRODUCCION LTDA" },
      { nit: "1001", nombre: "QUINTERO RAMIREZ CAROLINA" },
    ];
    expect([...tercerosPorNombreCortado("IMPORTACIONES R", t).keys()]).toEqual(["900500001"]);
    expect([...tercerosPorNombreCortado("SOLUCIONES DE P", t).keys()].sort()).toEqual([
      "900500002",
      "900500003",
    ]);
    // Apellido primero en el tercero y nombre cortado en el banco.
    expect([...tercerosPorNombreCortado("CAROLINA QUINTE", t).keys()]).toEqual(["1001"]);
  });
  it("sin columna TERCERO, el pago a proveedor se cruza con su factura por valor", () => {
    const c = ctx({
      terceros: [...ctx().terceros, { nit: "900500001", nombre: "IMPORTACIONES ROGELIO RUEDA S.A.S" }],
      cxp: [
        ...ctx().cxp,
        cxpDe(20, 1822060, "900500001", "IMPORTACIONES ROGELIO RUEDA S.A.S", "2026-10-20", "RR-8500"),
        cxpDe(21, 60333, "900500001", "IMPORTACIONES ROGELIO RUEDA S.A.S", "2026-10-25", "RR-8501"),
      ],
    });
    const p = proponerEgreso(
      mov({ descripcion: "PAGO A PROVE IMPORTACIONES R", valor: 1822060, relacion: null }),
      c,
    );
    expect(p.terceroNit).toBe("900500001");
    expect(p.tipo).toBe("pago_facturas");
    expect(p.items.map((i) => i.consecutive)).toEqual([20]);
    expect(p.listo).toBe(true);
  });
  it("si el comienzo del nombre es de varios terceros, gana el que tiene una factura con ese valor", () => {
    const c = ctx({
      terceros: [
        ...ctx().terceros,
        { nit: "900500002", nombre: "SOLUCIONES DE PINTURA SAS" },
        { nit: "900500003", nombre: "SOLUCIONES DE PRODUCCION LTDA" },
      ],
      cxp: [...ctx().cxp, cxpDe(30, 429114, "900500003", "SOLUCIONES DE PRODUCCION LTDA", "2026-10-20", "SP-1")],
    });
    const p = proponerEgreso(
      mov({ descripcion: "PAGO A PROVE SOLUCIONES DE P", valor: 429114, relacion: null }),
      c,
    );
    expect(p.terceroNit).toBe("900500003");
    expect(p.listo).toBe(true);
  });
  it("si es de varios y ninguno tiene el valor, pide elegir y lista las opciones", () => {
    const c = ctx({
      terceros: [
        ...ctx().terceros,
        { nit: "900500002", nombre: "SOLUCIONES DE PINTURA SAS" },
        { nit: "900500003", nombre: "SOLUCIONES DE PRODUCCION LTDA" },
      ],
    });
    const p = proponerEgreso(
      mov({ descripcion: "PAGO A PROVE SOLUCIONES DE P", valor: 777, relacion: null }),
      c,
    );
    expect(p.terceroNit).toBeNull();
    expect(p.listo).toBe(false);
    expect(p.motivos.join(" ")).toMatch(/SOLUCIONES DE PINTURA SAS; SOLUCIONES DE PRODUCCION LTDA/);
  });
  it("una cuenta de cobro se cruza con la CxP de la persona aunque haya una regla «detallado»", () => {
    const c = ctx({
      terceros: [...ctx().terceros, { nit: "70999111", nombre: "NICOLAS CANO AGUDELO" }],
      cxp: [...ctx().cxp, cxpDe(40, 2500000, "70999111", "NICOLAS CANO AGUDELO", "2026-11-05", "CC-7")],
      conceptos: [{ patron: "concepto:cuenta_cobro", tipo: "detallado", cuenta_debito: "51359501", tercero_nit: null }],
    });
    const p = proponerEgreso(
      mov({ descripcion: "PAGO A PROVE NICOLAS CANO AG", relacion: "CTA. COBRO", valor: 2500000 }),
      c,
    );
    expect(p.terceroNit).toBe("70999111");
    expect(p.tipo).toBe("pago_facturas");
    expect(p.listo).toBe(true);
  });
});

describe("combinaciones de facturas que suman el pago", () => {
  const mk = (n: number, b: number) =>
    cxpDe(n, b, "900777000", "PROVEEDOR UNO SAS", `2026-10-${String(n).padStart(2, "0")}`, `F-${n}`);
  it("una combinación única de facturas no consecutivas se cruza", () => {
    const cxp = [mk(1, 100000), mk(2, 250000), mk(3, 333333), mk(4, 70000)];
    const r = cruceFacturasPorValor(cxp, "900777000", 403333);
    expect(r?.items.map((i) => i.consecutive)).toEqual([3, 4]);
    expect(r?.ambiguo).toBeFalsy();
  });
  it("varias combinaciones se avisan como ambiguas", () => {
    const cxp = [mk(1, 120000), mk(2, 300000), mk(3, 250000), mk(4, 150000), mk(5, 100000)];
    const r = cruceFacturasPorValor(cxp, "900777000", 400000);
    expect(r?.ambiguo).toBe(true);
  });
});

describe("pagos de la cuenta Davivienda", () => {
  const libro = (consolidado: unknown[][], davi: unknown[][]) => {
    const wb = XLSX.utils.book_new();
    XLSX.utils.book_append_sheet(wb, XLSX.utils.aoa_to_sheet(consolidado), "Consolidado");
    XLSX.utils.book_append_sheet(wb, XLSX.utils.aoa_to_sheet(davi), "Davivienda (B)");
    return new Uint8Array(XLSX.write(wb, { type: "array", bookType: "xlsx" }));
  };
  const encC = ["FECHA", "DESCRIPCIÓN", "TERCERO", "VALOR", "CUENTA", "RELACIÓN", "APLICACIÓN", "OBSERVACIONES"];
  const encD = ["FECHA", "DOC.", "DESCRIPCIÓN", "TRANSACCIÓN", "VALOR", "RELACIÓN", "APLICACIÓN"];
  it("sin movimientos de DAVIVIENDA en el Consolidado, sus pagos se leen de su hoja", () => {
    const l = leerConsolidadoPagos(
      libro(
        [encC, ["2026-11-03", "GTO", null, -1000, "AHORROS", "GTO. BANCARIO", null, null]],
        [
          encD,
          ["2026-11-20", "1", "Cobro IVA Servicios", "Nota Débito", -17366, "IVA BANCARIO", null],
          ["2026-11-20", "2", "Abono ACH Bold", "Nota Crédito", 5000000, "RC-1-24826", null],
        ],
      ),
      "NOVIEMBRE_2026.xlsx",
    );
    expect(l.egresos.map((e) => e.cuenta)).toEqual(["AHORROS", "DAVIVIENDA"]);
    expect(l.egresos[1]).toMatchObject({ valor: 17366, relacion: "IVA BANCARIO" });
    expect(l.ingresos).toBe(1);
  });
  it("si el Consolidado ya trae DAVIVIENDA, no se duplican", () => {
    const l = leerConsolidadoPagos(
      libro(
        [encC, ["2026-11-20", "Cobro IVA Servicios", null, -17366, "DAVIVIENDA", "IVA BANCARIO", null, null]],
        [encD, ["2026-11-20", "1", "Cobro IVA Servicios", "Nota Débito", -17366, "IVA BANCARIO", null]],
      ),
      "NOVIEMBRE_2026.xlsx",
    );
    expect(l.egresos).toHaveLength(1);
  });
});

import { asignarPorRelacion } from "./egresos";

describe("replicar un tratamiento respeta la relación de cada pago", () => {
  const abiertas = () =>
    [266, 340, 358, 367, 383].map((n, i) => ({
      prefix: "FC-1",
      consecutive: 100 + n,
      quote: 1,
      due_date: `2026-11-${String(i + 1).padStart(2, "0")}`,
      balance: 6100,
      factura_proveedor: `FE-${n}`,
      disponible: 6100,
    }));
  it("«FE 367» va completa a la FE-367, no partida entre dos facturas", () => {
    const a = abiertas();
    const r = asignarPorRelacion("FE 367", null, 6100, a);
    expect(r?.items.map((i) => [i.factura, i.valor])).toEqual([["FE-367", 6100]]);
    expect(r?.faltantes).toEqual([]);
    expect(a.find((x) => x.factura_proveedor === "FE-367")?.disponible).toBe(0);
    expect(a.find((x) => x.factura_proveedor === "FE-266")?.disponible).toBe(6100);
  });
  it("varios documentos en la relación, cada uno con su valor de las observaciones", () => {
    const r = asignarPorRelacion("FE 340\nFE 358", "FE 340 $ 2.200\nFE 358 $ 3.900", 6100, abiertas());
    expect(r?.items.map((i) => [i.factura, i.valor])).toEqual([
      ["FE-340", 2200],
      ["FE-358", 3900],
    ]);
  });
  it("una factura citada que no está abierta se avisa y no se reemplaza por otra", () => {
    const r = asignarPorRelacion("FE 999", null, 6100, abiertas());
    expect(r?.items).toEqual([]);
    expect(r?.faltantes).toEqual(["FE 999"]);
  });
  it("sin facturas en la relación, o con N/F, devuelve null (se aplica por antigüedad / sin factura)", () => {
    expect(asignarPorRelacion(null, null, 6100, abiertas())).toBeNull();
    expect(asignarPorRelacion("N/F - Tiquete: 262841", null, 6100, abiertas())).toBeNull();
  });
});

describe("pago cercano al saldo y pago sin factura que cruce", () => {
  const ajustes = {
    debito: "53958101",
    credito: "42958101",
    cxp: "22050501",
    tope: 1000,
    anticipo: "13300501",
  };
  const c = (p: Partial<Contexto> = {}) =>
    ctx({
      ajustes,
      terceros: [
        { nit: "900334852", nombre: "SUMINISTROS MEJIA GAVIRIA S.A.S." },
        { nit: "860502609", nombre: "DHL EXPRESS COLOMBIA LTDA" },
      ],
      cxp: [
        cxpDe(30, 164642, "900334852", "SUMINISTROS MEJIA GAVIRIA S.A.S.", "2026-10-01", "FC-176885"),
        cxpDe(31, 185211.6, "900334852", "SUMINISTROS MEJIA GAVIRIA S.A.S.", "2026-10-20", "FE-219292"),
        cxpDe(32, 351000, "860502609", "DHL EXPRESS COLOMBIA LTDA", "2026-10-05", "DHL-1"),
      ],
      ...p,
    });

  it("pago unos centavos menor que el saldo (cruce por valor): saldo completo y ajuste crédito", () => {
    const p = proponerEgreso(
      mov({ descripcion: "PAGO A PROVE SUMINISTROS MEJ", valor: 185211, relacion: null }),
      c(),
    );
    expect(p.tipo).toBe("pago_facturas");
    expect(p.items.map((i) => [i.consecutive, i.valor])).toEqual([[31, 185211.6]]);
    expect(p.ajuste).toEqual({ valor: -0.6, cuenta: "42958101" });
    expect(p.listo).toBe(true);
  });
  it("pago unos centavos mayor que el saldo: ajuste débito (ya funcionaba)", () => {
    const p = proponerEgreso(
      mov({ descripcion: "PAGO A PROVE SUMINISTROS MEJ", valor: 185212, relacion: null }),
      c(),
    );
    expect(p.items.map((i) => i.valor)).toEqual([185211.6]);
    expect(p.ajuste?.valor).toBeCloseTo(0.4, 2);
    expect(p.ajuste?.cuenta).toBe("53958101");
  });
  it("con la factura citada en la relación también se aplica el saldo completo", () => {
    const p = proponerEgreso(
      mov({ tercero: "SUMINISTROS MEJIA", terceroNit: "900334852", valor: 185211, relacion: "FE 219292" }),
      c(),
    );
    expect(p.items.map((i) => [i.consecutive, i.valor])).toEqual([[31, 185211.6]]);
    expect(p.ajuste).toEqual({ valor: -0.6, cuenta: "42958101" });
    expect(p.motivos).toEqual([]);
    expect(p.listo).toBe(true);
  });
  it("un abono declarado se respeta: no se completa el saldo", () => {
    const p = proponerEgreso(
      mov({
        tercero: "SUMINISTROS MEJIA",
        terceroNit: "900334852",
        valor: 185211,
        relacion: "FE 219292",
        aplicacion: "ABONO",
      }),
      c(),
    );
    expect(p.items.map((i) => i.valor)).toEqual([185211]);
    expect(p.ajuste).toBeUndefined();
  });
  it("una diferencia mayor a $1 no se esconde como ajuste: sigue por revisar", () => {
    const p = proponerEgreso(
      mov({ tercero: "SUMINISTROS MEJIA", terceroNit: "900334852", valor: 185200, relacion: "FE 219292" }),
      c(),
    );
    expect(p.items.map((i) => i.valor)).toEqual([185200]);
    expect(p.listo).toBe(false);
  });

  const precedenteDhl = {
    porTercero: new Map([["860502609", new Map([["53958101", 7], ["73350501", 1]])]]),
    porConcepto: new Map(),
    terceroPorConcepto: new Map(),
    bancos: new Map(),
    comprobantes: 8,
  };
  it("DHL: sin factura que cruce por valor queda como anticipo, no con una cuenta del histórico", () => {
    const p = proponerEgreso(
      mov({ descripcion: "PAGO PSE DHL Express Colombi", valor: 194000, relacion: null }),
      c({ precedente: precedenteDhl }),
    );
    expect(p.tipo).toBe("anticipo");
    expect(p.terceroNit).toBe("860502609");
    expect(p.cuentas).toEqual([]);
    expect(p.listo).toBe(true);
  });
  it("anticipo por defecto sin forma de pago: queda por revisar", () => {
    const p = proponerEgreso(
      mov({ descripcion: "PAGO PSE DHL Express Colombi", valor: 194000, cuenta: "OTRA" }),
      c(),
    );
    expect(p.tipo).toBe("anticipo");
    expect(p.listo).toBe(false);
    expect(p.motivos.join(" ")).toMatch(/forma de pago/);
  });
  it("una regla «detallado» enseñada por la usuaria se respeta", () => {
    const m = mov({ descripcion: "PAGO PSE DHL Express Colombi", valor: 194000, relacion: null });
    const p = proponerEgreso(
      m,
      c({
        conceptos: [
          { patron: patronConcepto(m), tipo: "detallado", cuenta_debito: "73350501", tercero_nit: null },
        ],
      }),
    );
    expect(p.tipo).toBe("detallado");
    expect(p.cuentas.find((x) => x.movimiento === "Debit")?.code).toBe("73350501");
  });
  it("con relación escrita (p. ej. N/F) no se vuelve anticipo", () => {
    const p = proponerEgreso(
      mov({ descripcion: "PAGO PSE DHL Express Colombi", valor: 194000, relacion: "N/F - guía 123" }),
      c(),
    );
    expect(p.tipo).toBe("detallado");
  });
  it("el ajuste al peso del histórico nunca es la cuenta del gasto", () => {
    const m = mov({
      descripcion: "PARQUEADERO",
      tercero: "DHL EXPRESS COLOMBIA LTDA",
      terceroNit: "860502609",
      valor: 5000,
      relacion: "N/F - tiquete 55",
    });
    const soloAjuste = {
      ...precedenteDhl,
      porTercero: new Map([["860502609", new Map([["53958101", 7]])]]),
    };
    const p = proponerEgreso(m, c({ precedente: soloAjuste }));
    expect(p.tipo).toBe("detallado");
    expect(p.cuentas.find((x) => x.movimiento === "Debit")).toBeUndefined();
    expect(p.motivos.join(" ")).toMatch(/Falta la cuenta débito/);
    // Si además hay una cuenta de gasto real en el histórico, esa es la que se propone.
    const conGasto = proponerEgreso(m, c({ precedente: precedenteDhl }));
    expect(conGasto.cuentas.find((x) => x.movimiento === "Debit")?.code).toBe("73350501");
  });
});

describe("pagos por revisar de noviembre: nómina, familias y N/F", () => {
  it("nómina con el nombre cortado en la columna TERCERO se completa por el comienzo", () => {
    const p = proponerEgreso(
      mov({
        descripcion: "PAGO A NOMIN Carlos Mario He",
        tercero: "CARLOS MARIO HE",
        relacion: "NÓM. 1Q NOVIEMBRE",
        valor: 1022960,
      }),
      ctx(),
    );
    expect(p.terceroNit).toBe("1003");
  });
  it("un nombre cortado que no existe en Siigo sigue pidiendo el tercero", () => {
    const p = proponerEgreso(
      mov({
        descripcion: "PAGO A NOMIN Maria del Pilar",
        tercero: "MARIA DEL PILAR",
        relacion: "NÓM. 1Q NOVIEMBRE",
        valor: 1296452,
      }),
      ctx(),
    );
    expect(p.terceroNit).toBeNull();
    expect(p.motivos.join(" ")).toMatch(/Falta el tercero/);
  });
  it("«IVAN NOMINA SEP» se resuelve con quien tiene cuentas por pagar con ese nombre", () => {
    const p = proponerEgreso(
      mov({
        descripcion: "IVAN NOMINA SEP",
        tercero: "IVAN NOMINA SEP",
        relacion: "NÓM SEP DON IVAN",
        valor: 1746700,
        cuenta: "CORRIENTE",
      }),
      ctx(),
    );
    expect(p.terceroNit).toBe("70222002");
  });
  it("entre dos terceros parecidos gana el único que tiene cuentas por pagar abiertas", () => {
    const c = ctx({
      terceros: [
        ...ctx().terceros,
        { nit: "900500001", nombre: "IMPORTACIONES ROGELIO RUEDA S.A.S" },
        { nit: "900500009", nombre: "IMPORTACIONES REYPAR SAS" },
      ],
      cxp: [
        ...ctx().cxp,
        cxpDe(50, 1000000, "900500001", "IMPORTACIONES ROGELIO RUEDA S.A.S", "2026-10-20", "RR-1"),
      ],
    });
    const p = proponerEgreso(
      mov({ descripcion: "PAGO A PROVE IMPORTACIONES R", valor: 232050, relacion: null }),
      c,
    );
    expect(p.terceroNit).toBe("900500001");
    expect(p.tipo).toBe("anticipo");
    expect(p.listo).toBe(true);
  });
  it("si los dos tienen cuentas por pagar, sigue pidiendo elegir", () => {
    const c = ctx({
      terceros: [
        ...ctx().terceros,
        { nit: "900500001", nombre: "IMPORTACIONES ROGELIO RUEDA S.A.S" },
        { nit: "900500009", nombre: "IMPORTACIONES REYPAR SAS" },
      ],
      cxp: [
        ...ctx().cxp,
        cxpDe(50, 1000000, "900500001", "IMPORTACIONES ROGELIO RUEDA S.A.S", "2026-10-20", "RR-1"),
        cxpDe(51, 500000, "900500009", "IMPORTACIONES REYPAR SAS", "2026-10-21", "RY-1"),
      ],
    });
    const p = proponerEgreso(
      mov({ descripcion: "PAGO A PROVE IMPORTACIONES R", valor: 232050, relacion: null }),
      c,
    );
    expect(p.terceroNit).toBeNull();
    expect(p.motivos.join(" ")).toMatch(/varios terceros/);
  });
  it("«PAGO SV DHL …» y «COMPRA EN DHL …» reconocen al proveedor; la compra con tarjeta solo es anticipo si tiene facturas", () => {
    const base = {
      terceros: [{ nit: "860502609", nombre: "DHL EXPRESS COLOMBIA LTDA" }],
    };
    const conFactura = ctx({
      ...base,
      cxp: [cxpDe(60, 351000, "860502609", "DHL EXPRESS COLOMBIA LTDA", "2026-10-05", "DHL-1")],
    });
    expect(
      proponerEgreso(mov({ descripcion: "PAGO SV DHL EXPRESS COLOMBIA", valor: 189952 }), conFactura)
        .terceroNit,
    ).toBe("860502609");
    const compra = proponerEgreso(
      mov({ descripcion: "COMPRA EN DHL EXPRES", valor: 4587052 }),
      conFactura,
    );
    expect(compra.terceroNit).toBe("860502609");
    expect(compra.tipo).toBe("anticipo");
    const sinFactura = proponerEgreso(
      mov({ descripcion: "COMPRA EN DHL EXPRES", valor: 4587052 }),
      ctx({ ...base, cxp: [] }),
    );
    expect(sinFactura.tipo).toBe("detallado");
  });
  it("una descripción de la misma familia comparte la regla («TCC SMART» + ciudad)", () => {
    expect(claveFamilia("TCC SMART CALI JOSE M. CORDIBA")).toBe("TCC SMART");
    expect(claveFamilia("TCC SMART BGTA MAZUREN")).toBe("TCC SMART");
    expect(claveFamilia("PAGO A PROVE IMPORTACIONES R")).toBe("IMPORTACIONES R");
    expect(claveFamilia("GASOLINA")).toBe("GASOLINA");
    const m1 = mov({ descripcion: "TCC SMART CALI JOSE M. CORDIBA", valor: 20200, cuenta: "CORRIENTE" });
    const m2 = mov({ descripcion: "TCC SMART MADRID", valor: 22600, cuenta: "CORRIENTE" });
    expect(patronConcepto(m1)).toBe(patronConcepto(m2));
    const regla = { patron: patronConcepto(m1), tipo: "detallado", cuenta_debito: "62350501", tercero_nit: "900111222" };
    const p = proponerEgreso(m2, ctx({ conceptos: [regla] }));
    expect(p.cuentas.find((x) => x.movimiento === "Debit")?.code).toBe("62350501");
    expect(p.terceroNit).toBe("900111222");
    expect(p.listo).toBe(true);
  });
  it("una regla de anticipo enseñada con su tercero lo aplica a los pagos de la misma familia", () => {
    const m = mov({ descripcion: "PAGO SV DHL EXPRESS CLOMBIA L", valor: 189952 });
    const regla = { patron: patronConcepto(m), tipo: "anticipo", cuenta_debito: null, tercero_nit: "860502609" };
    const p = proponerEgreso(m, ctx({ conceptos: [regla] }));
    expect(p.tipo).toBe("anticipo");
    expect(p.terceroNit).toBe("860502609");
    expect(p.listo).toBe(true);
  });
  it("una regla guardada con el patrón anterior (4 palabras) se sigue reconociendo", () => {
    const m = mov({ descripcion: "TCC SMART CALI JOSE M. CORDIBA", valor: 20200, cuenta: "CORRIENTE" });
    const regla = { patron: "descripcion:TCC SMART CALI JOSE", tipo: "detallado", cuenta_debito: "62350501", tercero_nit: "900111222" };
    const p = proponerEgreso(m, ctx({ conceptos: [regla] }));
    expect(p.cuentas.find((x) => x.movimiento === "Debit")?.code).toBe("62350501");
  });
  it("un pago N/F con la cuenta ya enseñada queda listo; sin regla sigue por revisar", () => {
    const m = mov({
      descripcion: "GASOLINA",
      tercero: "PINTURAS DEL VALLE S.A.S.",
      relacion: "N/F - Orden de Venta: 231084",
      valor: 100000,
    });
    const sin = proponerEgreso(m, ctx());
    expect(sin.listo).toBe(false);
    expect(sin.motivos.join(" ")).toMatch(/N\/F/);
    const con = proponerEgreso(
      m,
      ctx({ conceptos: [{ patron: "descripcion:GASOLINA", tipo: "detallado", cuenta_debito: "51353501", tercero_nit: null }] }),
    );
    expect(con.listo).toBe(true);
    expect(con.cuentas.find((x) => x.movimiento === "Debit")?.code).toBe("51353501");
  });
});

describe("reglas de LIGIA, gasolina, TCC y «Ajuste CC»", () => {
  const ligia = [
    cxpDe(10, 450000, "43111222", "MARTHA LIGIA GOMEZ", "2026-10-01", "ML-1"),
    cxpDe(11, 250000, "43111222", "MARTHA LIGIA GOMEZ", "2026-10-20", "ML-2"),
  ];
  const tcc = [
    cxpDe(20, 36000, "800222333", "TCC S.A.S.", "2026-10-05", "Z-100"),
    cxpDe(21, 72000, "800222333", "TCC S.A.S.", "2026-10-09", "Z-101"),
  ];
  const puc = new Map([
    ["51353501", "Combustibles y lubricantes"],
    ["62350501", "Fletes y acarreos"],
    ["6235", "Fletes"],
  ]);

  it("relación LIGIA: se cruza con las CxP de Martha Ligia (valor exacto)", () => {
    const m = mov({ descripcion: "PAGO PSE", tercero: null, relacion: "LIGIA", valor: 250000 });
    const p = proponerEgreso(m, ctx({ cxp: ligia }));
    expect(p.tipo).toBe("pago_facturas");
    expect(p.terceroNit).toBe("43111222");
    expect(p.items.map((i) => i.consecutive)).toEqual([11]);
  });
  it("relación LIGIA sin valor exacto: la más antigua primero y el excedente a anticipo", () => {
    const m = mov({ descripcion: "PAGO PSE", relacion: "LIGIA", valor: 800000 });
    const p = proponerEgreso(m, ctx({ cxp: ligia }));
    expect(p.terceroNit).toBe("43111222");
    expect(p.items.map((i) => i.consecutive)).toEqual([10, 11]);
  });
  it("una relación que no es nombre de persona (NOMINA) no se trata como LIGIA", () => {
    const m = mov({ descripcion: "PAGO PSE", relacion: "NOMINA", valor: 250000 });
    const p = proponerEgreso(m, ctx({ cxp: ligia }));
    expect(p.terceroNit).not.toBe("43111222");
  });
  it("gasolina sin factura por pagar: directo a la cuenta de combustibles (sin pedir N/F)", () => {
    const m = mov({
      descripcion: "GASOLINA",
      tercero: "PINTURAS DEL VALLE S.A.S.",
      relacion: "N/F - tiquete 55",
      valor: 60000,
    });
    const p = proponerEgreso(m, ctx({ pucNombres: puc }));
    expect(p.tipo).toBe("detallado");
    expect(p.cuentas.find((x) => x.movimiento === "Debit")?.code).toBe("51353501");
    expect(p.listo).toBe(true);
  });
  it("TCC cruza por valor con sus facturas por pagar", () => {
    const m = mov({ descripcion: "TCC SMART CALI JOSE M", tercero: null, valor: 72000 });
    const p = proponerEgreso(m, ctx({ cxp: tcc, terceros: [{ nit: "800222333", nombre: "TCC S.A.S." }], pucNombres: puc }));
    expect(p.tipo).toBe("pago_facturas");
    expect(p.items.map((i) => i.consecutive)).toEqual([21]);
  });
  it("TCC que no cruza por valor va directo a la cuenta de fletes", () => {
    const m = mov({ descripcion: "TCC SMART CALI JOSE M", tercero: null, valor: 20200 });
    const p = proponerEgreso(m, ctx({ cxp: tcc, terceros: [{ nit: "800222333", nombre: "TCC S.A.S." }], pucNombres: puc }));
    expect(p.tipo).toBe("detallado");
    expect(p.cuentas.find((x) => x.movimiento === "Debit")?.code).toBe("62350501");
  });
  it("flete con factura citada que no está en CxP: directo a fletes, no queda trabado", () => {
    const m = mov({
      descripcion: "PAGO PSE TCC",
      tercero: "TCC S.A.S.",
      relacion: "Z999",
      valor: 15000,
    });
    const p = proponerEgreso(m, ctx({ cxp: tcc, terceros: [{ nit: "800222333", nombre: "TCC S.A.S." }], pucNombres: puc }));
    expect(p.tipo).toBe("detallado");
    expect(p.cuentas.find((x) => x.movimiento === "Debit")?.code).toBe("62350501");
  });
  it("«Ajuste CC-1» en la relación: sin recibo de pago", () => {
    const m = mov({ descripcion: "TRANSFERENCIA CTA SUC VIRTUAL", relacion: "Ajuste CC-1-952", valor: 500000 });
    const p = proponerEgreso(m, ctx());
    expect(p.tipo).toBe("omitir");
    expect(p.listo).toBe(true);
  });
});

describe("desempate por el histórico de Siigo y motivos que explican", () => {
  const terceros = [
    { nit: "1001", nombre: "CARLOS MARIO HERNANDEZ LOPEZ" },
    { nit: "1002", nombre: "CARLOS MARIO HENAO RIOS" },
    { nit: "2001", nombre: "GOMEZ DIAZ PAOLA ANDREA ESCOBAR" },
  ];
  const precedente = {
    porTercero: new Map([["1002", new Map([["25050501", 6]])]]),
    porConcepto: new Map(),
    bancos: new Map(),
  } as unknown as NonNullable<Contexto["precedente"]>;
  it("varios empleados con el mismo comienzo: gana el que tiene sueldos en el histórico", () => {
    const m = mov({ descripcion: "PAGO A NOMIN Carlos Mario He", tercero: "CARLOS MARIO HE", relacion: "NÓM. 1Q NOVIEMBRE", valor: 1022960 });
    const p = proponerEgreso(m, ctx({ terceros, precedente }));
    expect(p.terceroNit).toBe("1002");
  });
  it("sin histórico que desempate, el motivo lista los parecidos", () => {
    const m = mov({ descripcion: "PAGO A NOMIN Carlos Mario He", tercero: "CARLOS MARIO HE", relacion: "NÓM. 1Q NOVIEMBRE", valor: 1022960 });
    const p = proponerEgreso(m, ctx({ terceros }));
    expect(p.terceroNit).toBeNull();
    expect(p.motivos.join(" ")).toMatch(/2 terceros parecidos/);
  });
  it("«NÓM NOV DON IVAN»: se resuelve con las CxP de quien se llama Ivan", () => {
    const m = mov({ descripcion: "IVAN NOMINA NOV", tercero: "IVAN NOMINA NOV", relacion: "NÓM NOV DON IVAN", valor: 2114628 });
    const p = proponerEgreso(m, ctx());
    expect(p.terceroNit).toBe("70222002");
  });
  it("sin cuenta de fletes única, el motivo dice cuáles hay en el PUC", () => {
    const m = mov({ descripcion: "FLETE DIEGO BRAVO CALI", tercero: "PINTURAS DEL VALLE S.A.S.", valor: 65600 });
    const puc = new Map([["62350501", "Fletes"], ["73350501", "Fletes y acarreos"]]);
    const p = proponerEgreso(m, ctx({ pucNombres: puc }));
    expect(p.listo).toBe(false);
    expect(p.motivos.join(" ")).toMatch(/2 cuenta\(s\) parecidas/);
  });
});

describe("nómina: el empleado correcto por su historial de sueldos", () => {
  const terceros = [
    { nit: "1001", nombre: "Natalia Andrea Arboleda Arias" },
    { nit: "1002", nombre: "Natalia Andrea Castañeda Estrada" },
    { nit: "1003", nombre: "Natalia Andrea Giraldo" },
  ];
  const m = mov({
    descripcion: "PAGO A NOMIN Natalia Andrea",
    tercero: "NATALIA ANDREA",
    relacion: "NÓM. 2Q NOVIEMBRE",
    valor: 942742,
  });
  it("gana el único tercero con movimientos de sueldos en el auxiliar", () => {
    const p = proponerEgreso(m, ctx({ terceros, nominaNits: new Set(["1002"]) }));
    expect(p.terceroNit).toBe("1002");
  });
  it("si dos tienen historial de sueldos no adivina", () => {
    const p = proponerEgreso(m, ctx({ terceros, nominaNits: new Set(["1001", "1002"]) }));
    expect(p.terceroNit).toBeNull();
  });
  it("sin historial de nómina de ninguno, tampoco adivina", () => {
    const p = proponerEgreso(m, ctx({ terceros, nominaNits: new Set(["999"]) }));
    expect(p.terceroNit).toBeNull();
  });
});
