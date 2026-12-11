import { describe, expect, it } from "vitest";

import {
  abonoEnOrden,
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
