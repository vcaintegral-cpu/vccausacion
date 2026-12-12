import { beforeEach, describe, expect, it, vi } from "vitest";

type Recibo = { id: string; name?: string; observations?: string | null };
const siigo = {
  listado: [] as Recibo[],
  posts: [] as Array<Record<string, unknown>>,
  /** Qué hace cada POST: "ok" lo crea; "500" falla; "500-crea" falla pero Siigo lo crea igual. */
  guion: [] as Array<"ok" | "500" | "500-crea" | "500-ajeno">,
};

vi.mock("./siigo.server", () => ({
  siigoUseCompany: async () => undefined,
  siigoGet: async (ruta: string) => {
    if (ruta.startsWith("/v1/payment-receipts?")) return { results: siigo.listado };
    const id = ruta.split("/").pop()!;
    return { name: `RP-${id}` };
  },
  siigoPostConImpuestos: async (_ruta: string, payload: Record<string, unknown>) => {
    siigo.posts.push(payload);
    const paso = siigo.guion[siigo.posts.length - 1] ?? "500";
    const obs = String(payload["observations"] ?? "");
    if (paso === "ok") {
      siigo.listado.push({ id: `n${siigo.posts.length}`, observations: obs });
      return { id: `n${siigo.posts.length}`, name: `RP-4-${siigo.posts.length}` };
    }
    if (paso === "500-crea") siigo.listado.push({ id: "fantasma", name: "RP-4-9", observations: "Ref 7c92dce5" });
    if (paso === "500-ajeno") siigo.listado.push({ id: "ajeno", name: "RP-4-8", observations: "otro pago" });
    throw new Error('Siigo https://api.siigo.com/v1/payment-receipts respondió 500: {"Errors":[{"Code":"unhandled_error"}]}');
  },
}));
vi.mock("./egresos.server", () => ({ aprenderImpuestoCuenta: async () => undefined }));

import { egresosProbarVariantesCore } from "./egresos.functions";

function fakeDb(fila: Record<string, unknown>) {
  const egreso = { ...fila };
  const cxp: Array<{ op: string; vals?: unknown }> = [];
  const db = {
    from(tabla: string) {
      let op = "select";
      let vals: Record<string, unknown> | undefined;
      const q: Record<string, unknown> = {
        select: () => {
          if (op === "update") return Promise.resolve({ data: [{ id: egreso["id"] }], error: null });
          return q;
        },
        update: (v: Record<string, unknown>) => {
          op = "update";
          vals = v;
          return q;
        },
        delete: () => {
          op = "delete";
          return q;
        },
        eq: () => q,
        is: () => q,
        single: () => Promise.resolve({ data: egreso, error: null }),
        then: (res: (v: unknown) => unknown) => {
          if (tabla === "egresos" && op === "update") Object.assign(egreso, vals);
          if (tabla === "siigo_cuentas_por_pagar") cxp.push({ op, vals });
          return Promise.resolve({ data: null, error: null }).then(res);
        },
      };
      return q;
    },
  };
  return { db: db as never, egreso, cxp };
}

const payload = {
  date: "2026-11-05",
  type: "DebtPayment",
  items: [{ due: { prefix: "Z1", consecutive: 10, quote: 1 }, value: 1000, description: "Pago Z1-10" }],
  payment: { id: 1, value: 1000 },
  document: { id: 9 },
  supplier: { identification: "900000001", branch_office: 0 },
  observations: "TCC · Z1-10 · Ref 7c92dce5",
};
const base = () => ({
  id: "7c92dce5-0000-0000-0000-000000000000",
  company_id: "c1",
  estado: "error",
  siigo_id: null,
  propuesta: {
    tipo: "pago_facturas",
    items: [{ prefix: "Z1", consecutive: 10, quote: 1, saldo: 1000, valor: 1000 }],
  },
  siigo_payload: { partes: [{ parte: "pago", payload }], creados: [] },
});

beforeEach(() => {
  siigo.listado = [];
  siigo.posts = [];
  siigo.guion = [];
});

describe("probar variantes de un recibo con error", () => {
  it("se detiene en la primera variante que Siigo acepta y deja el recibo enviado", async () => {
    siigo.guion = ["500", "500", "ok"];
    const { db, egreso, cxp } = fakeDb(base());
    const r = await egresosProbarVariantesCore(db, String(egreso["id"]));
    expect(r.ok).toBe(true);
    expect(siigo.posts).toHaveLength(3); // no sigue después de la que pasó
    expect(r.intentos.map((i) => i.resultado)).toEqual(["rechazada", "rechazada", "aceptada"]);
    expect(egreso["estado"]).toBe("enviado");
    expect(egreso["siigo_id"]).toBe("n3");
    expect(cxp.some((c) => c.op === "delete")).toBe(true); // saldo local de la factura descontado
    // lo enviado en el intento aceptado es la 3.ª variante (observaciones sin «Ref»), valores intactos
    expect(siigo.posts[0]).toEqual(payload);
    const ok = siigo.posts[2] as { items: Array<{ value: number }>; supplier: { identification: string } };
    expect(ok.items[0]!.value).toBe(1000);
    expect(ok.supplier.identification).toBe("900000001");
  });

  it("si Siigo rechaza todas, no crea nada y el recibo sigue «Con error»", async () => {
    const { db, egreso } = fakeDb(base());
    const r = await egresosProbarVariantesCore(db, String(egreso["id"]));
    expect(r.ok).toBe(false);
    expect(r.message).toMatch(/rechazó las \d+ variantes/);
    expect(egreso["estado"]).toBe("error");
    expect(egreso["siigo_id"]).toBeNull();
    expect(siigo.posts.length).toBeGreaterThan(3);
  });

  it("un 500 que SÍ creó el recibo (con su Ref) se reconoce y no se sigue enviando", async () => {
    siigo.guion = ["500-crea"];
    const { db, egreso } = fakeDb(base());
    const r = await egresosProbarVariantesCore(db, String(egreso["id"]));
    expect(r.ok).toBe(true);
    expect(siigo.posts).toHaveLength(1);
    expect(egreso["estado"]).toBe("enviado");
    expect(egreso["siigo_id"]).toBe("fantasma");
  });

  it("si aparece un recibo ajeno después de un error, se detiene y avisa", async () => {
    siigo.guion = ["500-ajeno"];
    const { db, egreso } = fakeDb(base());
    const r = await egresosProbarVariantesCore(db, String(egreso["id"]));
    expect(r.ok).toBe(false);
    expect(r.message).toMatch(/recibo nuevo/);
    expect(siigo.posts).toHaveLength(1);
    expect(egreso["estado"]).toBe("error");
  });

  it("si Siigo ya tiene el recibo con su Ref, lo marca enviado sin enviar nada", async () => {
    siigo.listado = [{ id: "ya", name: "RP-4-1", observations: "x · Ref 7c92dce5" }];
    const { db, egreso } = fakeDb(base());
    const r = await egresosProbarVariantesCore(db, String(egreso["id"]));
    expect(r.ok).toBe(true);
    expect(siigo.posts).toHaveLength(0);
    expect(egreso["siigo_id"]).toBe("ya");
  });

  it("solo prueba recibos que están «Con error» y aún sin RP", async () => {
    await expect(
      egresosProbarVariantesCore(fakeDb({ ...base(), estado: "aprobado" }).db, "x"),
    ).rejects.toThrow(/Con error/);
    await expect(
      egresosProbarVariantesCore(fakeDb({ ...base(), siigo_id: "1" }).db, "x"),
    ).rejects.toThrow(/ya está en Siigo/);
  });
});
