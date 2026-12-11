import { describe, expect, it } from "vitest";

import { motivoGeneral, resumenMotivos } from "./egresos-motivos";

describe("resumen de motivos de los pagos por revisar", () => {
  it("agrupa el mismo mensaje aunque cambien facturas, valores y terceros", () => {
    expect(
      motivoGeneral("La factura FE 367 no está en las cuentas por pagar de Siigo (¿no está causada?)"),
    ).toBe(motivoGeneral("La factura FE 999 no está en las cuentas por pagar de Siigo (¿no está causada?)"));
    expect(motivoGeneral("Las facturas suman $1.234,50 y el pago es $2.000,00")).toBe(
      motivoGeneral("Las facturas suman $9,00 y el pago es $8,00"),
    );
    expect(motivoGeneral("Falta el tercero del pago «CAFETERIA X»")).toBe(
      motivoGeneral("Falta el tercero del pago «PARQUEADERO Y»"),
    );
  });
  it("cuenta cada motivo una vez por pago y ordena de mayor a menor", () => {
    const r = resumenMotivos([
      { motivos: ["Falta el tercero del pago «A»", "Falta el tercero del pago «B»"] },
      { motivos: ["Falta el tercero del pago «C»"] },
      { motivos: ["Falta la forma de pago de Siigo para «X»"] },
      { motivos: [] },
    ]);
    expect(r[0]).toMatchObject({ n: 2 });
    expect(r[0]!.motivo).toMatch(/Falta el tercero/);
    expect(r.map((x) => x.n)).toEqual([2, 1, 1]);
    expect(r.some((x) => x.motivo === "Sin motivo registrado")).toBe(true);
  });
});
