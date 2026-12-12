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

import { errorSiigoGeneral, resumenErroresSiigo } from "./egresos-motivos";
describe("errores de Siigo agrupados", () => {
  const e1 = 'Siigo https://api.siigo.com/v1/payment-receipts respondió 400: {"status":400,"errors":[{"code":"account_not_allowed","message":"The code 539581 cannot be used: transactional characteristic not allowed."}]}';
  const e2 = 'Siigo https://api.siigo.com/v1/payment-receipts respondió 400: {"status":400,"errors":[{"code":"account_not_allowed","message":"The code 743502 cannot be used: transactional characteristic not allowed."}]}';
  it("agrupa por código y mensaje sin importar el número de cuenta", () => {
    expect(errorSiigoGeneral(e1)).toBe(errorSiigoGeneral(e2));
    const r = resumenErroresSiigo([{ siigo_error: e1 }, { siigo_error: e2 }, { siigo_error: null }]);
    expect(r[0]!.n).toBe(2);
    expect(r.length).toBe(2);
  });
});

describe("error 500 de Siigo con llaves en mayúscula", () => {
  it("se agrupa por código y mensaje", () => {
    const e = 'Respuesta de Siigo incierta: verifica en Siigo si el recibo se creó antes de reintentar. Siigo https://api.siigo.com/v1/payment-receipts respondió 500: {"Status":500,"Errors":[{"Code":"unhandled_error","Message":"Unhandled error","Params":[]}]}';
    expect(errorSiigoGeneral(e)).toBe("unhandled_error: Unhandled error");
  });
});
