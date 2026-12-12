import { describe, expect, it } from "vitest";
import { soloAscii, variantesDe } from "./egresos-variantes";

const base = {
  date: "2026-11-04",
  type: "DebtPayment",
  items: [
    {
      due: { prefix: "Z1", consecutive: 10, quote: 1, date: "2026-11-30" },
      value: 1000,
      description: "Pago Z1-10 · Ñandú",
    },
  ],
  payment: { id: 1, value: 1000 },
  document: { id: 9 },
  supplier: { identification: "900000001", branch_office: 0 },
  observations: "TCC · Ñandú · Ref a70f7983",
};

describe("variantes de un recibo de pago", () => {
  it("la primera es el reintento exacto y no altera el original", () => {
    const v = variantesDe(base);
    expect(v[0]!.clave).toBe("tal_cual");
    expect(v[0]!.payload).toEqual(base);
    expect(v[0]!.payload).not.toBe(base);
  });

  it("cada variante cambia una sola cosa y deja el original intacto", () => {
    const antes = JSON.stringify(base);
    const v = Object.fromEntries(variantesDe(base).map((x) => [x.clave, x.payload]));
    expect(JSON.stringify(base)).toBe(antes);
    expect(v["sin_ref"]!["observations"]).toBe("TCC · Ñandú");
    expect(v["obs_ascii"]!["observations"]).toBe("TCC - Nandu - Ref a70f7983");
    expect(v["sin_obs"]!["observations"]).toBeUndefined();
    expect((v["sin_desc"]!["items"] as Array<Record<string, unknown>>)[0]!["description"]).toBeUndefined();
    expect((v["desc_ascii"]!["items"] as Array<Record<string, unknown>>)[0]!["description"]).toBe("Pago Z1-10 - Nandu");
    expect((v["sin_sucursal"]!["supplier"] as Record<string, unknown>)["branch_office"]).toBeUndefined();
    const due = ((v["sin_venc"]!["items"] as Array<Record<string, unknown>>)[0]!["due"]) as Record<string, unknown>;
    expect(due["date"]).toBeUndefined();
    expect(due["prefix"]).toBe("Z1");
  });

  it("no cambia valores, cuentas ni tercero en ninguna variante", () => {
    for (const x of variantesDe(base)) {
      const it = (x.payload["items"] as Array<Record<string, unknown>>)[0]!;
      expect(it["value"]).toBe(1000);
      expect((it["due"] as Record<string, unknown>)["consecutive"]).toBe(10);
      expect((x.payload["supplier"] as Record<string, unknown>)["identification"]).toBe("900000001");
      expect(x.payload["payment"]).toEqual(base.payment);
    }
  });

  it("omite las variantes que no aplican y las que dan el mismo recibo", () => {
    const simple = {
      date: "2026-11-04",
      type: "Detailed",
      items: [{ account: { code: "1", movement: "Debit" }, value: 5 }],
      document: { id: 9 },
      supplier: { identification: "1" },
    };
    const claves = variantesDe(simple).map((x) => x.clave);
    expect(claves).toEqual(["tal_cual", "minimo"].filter((c) => claves.includes(c)));
    expect(claves).not.toContain("sin_ref");
    expect(claves).not.toContain("sin_sucursal");
    // «mínimo» sin nada que quitar es idéntico al original: no se repite.
    expect(claves).toEqual(["tal_cual"]);
  });

  it("soloAscii quita tildes, «·» y símbolos", () => {
    expect(soloAscii("Café · C&B «x»")).toBe("Cafe - C B x");
  });
});
