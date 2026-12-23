import { beforeEach, describe, expect, it, vi } from "vitest";

import { emparejarNotasYaEnSiigo, emparejarYaEnSiigo } from "./piloto-ya-en-siigo";

const compra = (o: Partial<{ id: string; name: string; nit: string; factura: string; cufe: string | null; esNota: boolean }>) => ({
  id: "s1",
  name: "FC-1-100",
  nit: "900123456",
  factura: "FE1234",
  cufe: null,
  esNota: false,
  ...o,
});

describe("emparejarYaEnSiigo", () => {
  it("cruza por tercero y número sin importar guiones, ceros ni dígito de verificación", () => {
    const r = emparejarYaEnSiigo(
      [
        { id: "b1", prefix: "FE", number: "001234", provider_nit: "900.123.456-7" },
        { id: "b2", prefix: "FE", number: "9999", provider_nit: "900123456" },
      ],
      [compra({})],
    );
    expect(r.map((x) => x.borrador.id)).toEqual(["b1"]);
    expect(r[0]!.siigo.name).toBe("FC-1-100");
    expect(r[0]!.por).toBe("factura");
  });

  it("no cruza si el tercero es otro aunque el número coincida", () => {
    const r = emparejarYaEnSiigo(
      [{ id: "b1", prefix: "FE", number: "1234", provider_nit: "800000001" }],
      [compra({})],
    );
    expect(r).toEqual([]);
  });

  it("cruza por CUFE cuando los dos lo traen", () => {
    const r = emparejarYaEnSiigo(
      [{ id: "b1", prefix: null, number: "77", provider_nit: "1", cufe: "ABC123" }],
      [compra({ factura: "OTRO", cufe: "abc123" })],
    );
    expect(r).toHaveLength(1);
    expect(r[0]!.por).toBe("cufe");
  });

  it("las notas de Siigo no sirven para este cruce", () => {
    const r = emparejarYaEnSiigo(
      [{ id: "b1", prefix: "FE", number: "1234", provider_nit: "900123456" }],
      [compra({ esNota: true })],
    );
    expect(r).toEqual([]);
  });
});

describe("emparejarNotasYaEnSiigo", () => {
  const nd = (o: Partial<{ id: string; name: string; nit: string; date: string; total: number }>) => ({
    ...compra({ factura: "", esNota: true }),
    id: "nd1",
    name: "ND-1-45",
    nit: "890921335",
    date: "2026-11-20",
    total: 405627.68,
    ...o,
  });
  const nota = (o: Record<string, unknown> = {}) => ({
    id: "n1",
    prefix: "LYNA",
    number: "6839",
    provider_nit: "890.921.335-1",
    issue_date: "2026-11-18",
    total: -405627.68,
    ...o,
  });

  it("reconoce la nota crédito registrada como nota débito: mismo tercero, valor y fecha cercana", () => {
    const r = emparejarNotasYaEnSiigo([nota()], [nd({})]);
    expect(r).toHaveLength(1);
    expect(r[0]!.siigo.name).toBe("ND-1-45");
  });

  it("no cruza si el valor difiere más de $1, el tercero es otro o la fecha está lejos", () => {
    expect(emparejarNotasYaEnSiigo([nota()], [nd({ total: 405000 })])).toEqual([]);
    expect(emparejarNotasYaEnSiigo([nota()], [nd({ nit: "800000001" })])).toEqual([]);
    expect(emparejarNotasYaEnSiigo([nota()], [nd({ date: "2027-03-01" })])).toEqual([]);
    expect(emparejarNotasYaEnSiigo([nota({ total: -405628.5 })], [nd({})])).toHaveLength(1); // ±$1
  });

  it("cada nota de Siigo se usa una sola vez", () => {
    const r = emparejarNotasYaEnSiigo([nota({ id: "n1" }), nota({ id: "n2" })], [nd({})]);
    expect(r.map((x) => x.nota.id)).toEqual(["n1"]);
  });
});

// ---------------------------------------------------------------------------
// Servidor: marca como sincronizados los borradores que ya están en Siigo
// ---------------------------------------------------------------------------
type Fila = Record<string, unknown>;
const bd: Record<string, Fila[]> = {};
const siigoCompras: Array<ReturnType<typeof compra>> = [];
const siigoDebitos: Array<ReturnType<typeof compra> & { date?: string | null; total?: number | null }> = [];
let debitosNoDisponibles = false;

vi.mock("./siigo.server", () => ({ siigoUseCompany: async () => undefined }));
vi.mock("./conciliacion-dian.functions", () => ({
  leerPaginasSiigoCore: async (endpoint: string) => {
    if (endpoint === "debit-notes")
      return {
        registros: debitosNoDisponibles ? [] : siigoDebitos,
        siguientePagina: null,
        noDisponible: debitosNoDisponibles,
        escaneadas: siigoDebitos.length,
      };
    return { registros: siigoCompras, siguientePagina: null, noDisponible: false, escaneadas: siigoCompras.length };
  },
}));

type Filtro = (f: Fila) => boolean;
function db() {
  return {
    from(tabla: string) {
      const filtros: Filtro[] = [];
      let modo: "select" | "update" | "insert" = "select";
      let valores: Fila = {};
      let limite = Infinity;
      const q: Record<string, unknown> = {
        select: () => (modo === "update" ? ejecutar() : q),
        update: (v: Fila) => {
          modo = "update";
          valores = v;
          return q;
        },
        insert: async (v: Fila) => {
          (bd[tabla] ??= []).push(v);
          return { data: null, error: null };
        },
        eq: (c: string, v: unknown) => (filtros.push((f) => f[c] === v), q),
        in: (c: string, v: unknown[]) => (filtros.push((f) => v.includes(f[c])), q),
        gte: (c: string, v: string) => (filtros.push((f) => String(f[c]) >= v), q),
        lte: (c: string, v: string) => (filtros.push((f) => String(f[c]) <= v), q),
        is: (c: string, v: null) => (filtros.push((f) => (f[c] ?? null) === v), q),
        limit: (n: number) => ((limite = n), q),
        then: (res: (v: unknown) => unknown) => res(ejecutar()),
      };
      const ejecutar = () => {
        const filas = (bd[tabla] ?? []).filter((f) => filtros.every((x) => x(f))).slice(0, limite);
        if (modo === "update") for (const f of filas) Object.assign(f, valores);
        return { data: filas.map((f) => ({ ...f })), error: null };
      };
      return q;
    },
  } as never;
}

const borrador = (o: Fila): Fila => ({
  company_id: "c1",
  doc_kind: "compra",
  status: "borrador",
  issue_date: "2026-11-10",
  siigo_id: null,
  siigo_number: null,
  voucher_number: null,
  ...o,
});

import { marcarYaEnSiigo } from "./piloto-ya-en-siigo.server";

const mes = { desde: "2026-11-01", hasta: "2026-11-30" };

beforeEach(() => {
  for (const k of Object.keys(bd)) delete bd[k];
  siigoCompras.length = 0;
  siigoDebitos.length = 0;
  debitosNoDisponibles = false;
});

describe("marcarYaEnSiigo", () => {
  it("marca como sincronizado el borrador que ya está en Siigo y deja los demás", async () => {
    bd["invoices"] = [
      borrador({ id: "a", prefix: "FE", number: "1234", provider_nit: "900123456" }),
      borrador({ id: "b", prefix: "FE", number: "5555", provider_nit: "900123456" }),
    ];
    siigoCompras.push(compra({}));
    const r = await marcarYaEnSiigo(db(), "c1", mes);
    expect(r).toMatchObject({ revisados: 2, marcados: 1, incompleta: false });
    const a = bd["invoices"]!.find((f) => f["id"] === "a")!;
    expect(a).toMatchObject({
      status: "historico",
      siigo_status: "sincronizada",
      siigo_id: "s1",
      siigo_number: "FC-1-100",
    });
    expect(bd["invoices"]!.find((f) => f["id"] === "b")!["status"]).toBe("borrador");
    expect(bd["invoice_events"]).toHaveLength(1);
  });

  it("no toca facturas con comprobante interno, ya enviadas ni de otro mes", async () => {
    bd["invoices"] = [
      borrador({ id: "con-comprobante", prefix: "FE", number: "1234", provider_nit: "900123456", voucher_number: "000144" }),
      borrador({ id: "otro-mes", prefix: "FE", number: "1234", provider_nit: "900123456", issue_date: "2026-10-30" }),
      borrador({ id: "aprobada", prefix: "FE", number: "1234", provider_nit: "900123456", status: "aprobado" }),
    ];
    siigoCompras.push(compra({}));
    const r = await marcarYaEnSiigo(db(), "c1", mes);
    expect(r.revisados).toBe(0);
    expect(r.marcados).toBe(0);
    expect(bd["invoices"]!.every((f) => f["status"] !== "historico")).toBe(true);
  });

  it("cierra la pregunta por correo del proveedor cuando ya no le quedan borradores", async () => {
    bd["invoices"] = [borrador({ id: "a", prefix: "FE", number: "1234", provider_nit: "900123456" })];
    bd["piloto_decisiones"] = [
      { company_id: "c1", clave: "cuenta|900123456|2026-11", estado: "pendiente" },
      { company_id: "c1", clave: "cuenta|800000001|2026-11", estado: "pendiente" },
    ];
    siigoCompras.push(compra({}));
    const r = await marcarYaEnSiigo(db(), "c1", mes);
    expect(r.preguntasCerradas).toBe(1);
    expect(bd["piloto_decisiones"]!.map((d) => d["estado"])).toEqual(["descartada", "pendiente"]);
  });

  it("si el proveedor aún tiene otros borradores, su pregunta sigue abierta", async () => {
    bd["invoices"] = [
      borrador({ id: "a", prefix: "FE", number: "1234", provider_nit: "900123456" }),
      borrador({ id: "b", prefix: "FE", number: "7777", provider_nit: "900123456" }),
    ];
    bd["piloto_decisiones"] = [{ company_id: "c1", clave: "cuenta|900123456|2026-11", estado: "pendiente" }];
    siigoCompras.push(compra({}));
    const r = await marcarYaEnSiigo(db(), "c1", mes);
    expect(r.marcados).toBe(1);
    expect(r.preguntasCerradas).toBe(0);
    expect(bd["piloto_decisiones"]![0]!["estado"]).toBe("pendiente");
  });

  it("sin borradores no consulta Siigo", async () => {
    bd["invoices"] = [];
    const r = await marcarYaEnSiigo(db(), "c1", mes);
    expect(r).toMatchObject({ revisados: 0, marcados: 0 });
  });

  const notaBorrador = (o: Fila = {}) =>
    borrador({
      id: "nc",
      prefix: "LYNA",
      number: "6839",
      provider_nit: "890921335",
      issue_date: "2026-11-18",
      total: -405627.68,
      raw_extraction: { ia: { document_type: "nota_credito" } },
      ...o,
    });
  const nd = {
    ...compra({ factura: "", esNota: true }),
    id: "nd1",
    name: "ND-1-45",
    nit: "890921335",
    date: "2026-11-20",
    total: 405627.68,
  };

  it("aparta la nota crédito que ya está en Siigo como nota débito", async () => {
    bd["invoices"] = [
      notaBorrador(),
      borrador({ id: "f", prefix: "FE", number: "5555", provider_nit: "900123456" }),
    ];
    siigoDebitos.push(nd);
    const r = await marcarYaEnSiigo(db(), "c1", mes);
    expect(r).toMatchObject({ revisados: 2, marcados: 1, notasMarcadas: 1 });
    expect(bd["invoices"]!.find((f) => f["id"] === "nc")).toMatchObject({
      status: "historico",
      siigo_status: "sincronizada",
      siigo_number: "ND-1-45",
    });
    expect(bd["invoices"]!.find((f) => f["id"] === "f")!["status"]).toBe("borrador");
    expect(r.etiquetas[0]).toMatch(/^NC LYNA-6839/);
  });

  it("si Siigo no ofrece notas débito, la nota queda como está y no falla", async () => {
    bd["invoices"] = [notaBorrador()];
    debitosNoDisponibles = true;
    const r = await marcarYaEnSiigo(db(), "c1", mes);
    expect(r.marcados).toBe(0);
    expect(bd["invoices"]![0]!["status"]).toBe("borrador");
  });

  it("una nota crédito no se cruza con las facturas de compra", async () => {
    bd["invoices"] = [notaBorrador({ prefix: "FE", number: "1234", provider_nit: "900123456" })];
    siigoCompras.push(compra({}));
    const r = await marcarYaEnSiigo(db(), "c1", mes);
    expect(r.marcados).toBe(0);
  });
});

