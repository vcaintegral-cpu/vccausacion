import { describe, expect, it, vi } from "vitest";

const paginas: Array<Array<Record<string, unknown>>> = [];
vi.mock("@/lib/siigo.server", () => ({
  siigoGet: async (ruta: string) => {
    const page = Number(/page=(\d+)/.exec(ruta)?.[1] ?? 1);
    return { results: paginas[page - 1] ?? [] };
  },
  siigoPost: async () => ({}),
}));

import { siigoFindCustomers } from "./siigo-customers.server";

describe("siigoFindCustomers", () => {
  it("devuelve todos los registros con ese documento, sin repetir ni mezclar otros", async () => {
    paginas.length = 0;
    paginas.push([
      { id: "a", identification: "860016640", branch_office: 0, type: "Supplier", active: true },
      { id: "b", identification: "860.016.640-4", branch_office: 0, type: "Customer", active: true },
      { id: "a", identification: "860016640", branch_office: 0 },
      { id: "c", identification: "900000001", branch_office: 0 },
    ]);
    const r = await siigoFindCustomers("860016640-4");
    expect(r.map((c) => c.id).sort()).toEqual(["a", "b"]);
  });

  it("sin documento no consulta nada", async () => {
    expect(await siigoFindCustomers("")).toEqual([]);
  });
});
