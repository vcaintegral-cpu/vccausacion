import { describe, expect, it } from "vitest";
import { normalizarCentavos } from "./normalizar-centavos";

const linea = (subtotal: number, quantity = 1) => ({ subtotal, total: subtotal, quantity, unit_value: subtotal / quantity, discount: 0 });
const madecentro = (extra: Record<string, number> = {}) => ({
  subtotal: 42764.57,
  iva: 8125.28,
  impoconsumo: 0,
  discount: 11691.29,
  surcharge: 0,
  total: 50889.85,
  ...extra,
  lines: [linea(10899.87, 5), linea(10899.87, 5), linea(10899.87, 5), linea(3590.71), linea(6474.26)],
});

describe("normalizarCentavos", () => {
  it("lleva el centavo al renglón de mayor valor y anula el descuento informativo", () => {
    const r = normalizarCentavos(madecentro())!;
    expect(r.data.subtotal).toBe(42764.57);
    expect(r.data.discount).toBe(0);
    const suma = r.data.lines.reduce((s, l) => s + (l.subtotal ?? 0), 0);
    expect(Math.round(suma * 100)).toBe(4276457);
    expect(r.nota).toContain("Normalización de centavos");
  });
  it("subtotal bruto leído del PDF: usa el que implica el total", () => {
    const r = normalizarCentavos(madecentro({ subtotal: 54455.86, discount: 11691.28 }))!;
    expect(r.data.subtotal).toBe(42764.57);
    expect(r.data.discount).toBe(0);
  });
  it("no toca un descuento global real con renglones brutos", () => {
    const d = { subtotal: 1000, iva: 171, impoconsumo: 0, discount: 100, surcharge: 0, total: 1071, lines: [linea(1000)] };
    expect(normalizarCentavos(d)).toBeNull();
  });
  it("documento ya consistente: no cambia nada", () => {
    const d = { subtotal: 100, iva: 19, impoconsumo: 0, discount: 0, surcharge: 0, total: 119, lines: [linea(100)] };
    expect(normalizarCentavos(d)).toBeNull();
  });
  it("diferencia mayor al tope no se normaliza", () => {
    const d = { subtotal: 100, iva: 19, impoconsumo: 0, discount: 0, surcharge: 0, total: 119, lines: [linea(98)] };
    expect(normalizarCentavos(d)).toBeNull();
  });
});

describe("valores con más de 2 decimales (Excel de recibidos)", () => {
  it("normaliza usando los renglones ya redondeados a centavos", () => {
    const l = (v: number, q = 1) => ({ subtotal: v, total: v, quantity: q, unit_value: v / q, discount: 0 });
    const d = {
      subtotal: 42764.5666, iva: 8125.28, impoconsumo: 0, discount: 0, surcharge: 0, total: 50889.8466,
      lines: [l(10899.865, 5), l(10899.865, 5), l(10899.865, 5), l(3590.7083), l(6474.2566)],
    };
    const r = normalizarCentavos(d)!;
    expect(r).not.toBeNull();
    const suma = r.data.lines.reduce((s, x) => s + Math.round(Number(x.subtotal) * 100), 0);
    expect(suma).toBe(4276457);
    expect(r.data.subtotal).toBe(42764.57);
  });
});

describe("descuento por renglón ya incluido en el valor unitario", () => {
  it("anula el descuento del renglón si cantidad × unitario ya es el subtotal (Siigo lo restaría dos veces)", () => {
    const d = {
      subtotal: 200, iva: 38, impoconsumo: 0, discount: 0, surcharge: 0, total: 238,
      lines: [
        { subtotal: 100, total: 100, quantity: 1, unit_value: 100, discount: 20 },
        { subtotal: 100, total: 100, quantity: 2, unit_value: 50, discount: 0 },
      ],
    };
    const r = normalizarCentavos(d)!;
    expect(r.data.lines[0]!.discount).toBe(0);
    expect(r.nota).toContain("descuentos de renglón 20.00");
  });
  it("respeta el descuento cuando unitario bruto − descuento = subtotal", () => {
    const d = {
      subtotal: 100, iva: 19, impoconsumo: 0, discount: 0, surcharge: 0, total: 119,
      lines: [{ subtotal: 100, total: 100, quantity: 1, unit_value: 120, discount: 20 }],
    };
    expect(normalizarCentavos(d)).toBeNull();
  });
});

describe("unitario incoherente con el subtotal del renglón (PDF con cantidad redondeada)", () => {
  // PRESTIGE FLOORING FEID-5884: 83,56 × 65.100 − 73.433,19 ≠ 5.366.062,41 (el documento y su IVA sí cuadran).
  const d = {
    subtotal: 5366062.41, iva: 1019551.86, impoconsumo: 0, discount: 0, surcharge: 0, total: 6385614.27,
    lines: [{ subtotal: 5366062.41, total: 5366062.41, quantity: 83.56, unit_value: 65100, discount: 73433.19 }],
  };
  it("recalcula el unitario para que Siigo obtenga el subtotal del renglón", () => {
    const r = normalizarCentavos(d)!;
    expect(r).not.toBeNull();
    const l = r.data.lines[0]!;
    expect(Math.abs(l.quantity * l.unit_value - l.discount - 5366062.41)).toBeLessThan(0.01);
    expect(l.quantity).toBe(83.56);
    expect(l.discount).toBe(73433.19);
    expect(r.nota).toContain("valor unitario recalculado");
  });
  it("si los subtotales no cuadran con el documento no toca nada", () => {
    const malo = { ...d, lines: [{ ...d.lines[0]!, subtotal: 5000000, total: 5000000 }] };
    expect(normalizarCentavos(malo)).toBeNull();
  });
  it("un renglón coherente no cambia", () => {
    const ok = { subtotal: 100, iva: 19, impoconsumo: 0, discount: 0, surcharge: 0, total: 119, lines: [{ subtotal: 100, total: 100, quantity: 4, unit_value: 25, discount: 0 }] };
    expect(normalizarCentavos(ok)).toBeNull();
  });
});

describe("documento de un renglón: manda el encabezado si es coherente (FEID-5884, 2.º intento)", () => {
  // El PDF da qty 83,56 × 65.100 − 73.433,19 = 5.366.322,81 pero el renglón impreso y el IVA (19 %) son 5.366.062,41.
  const d = {
    subtotal: 5366062.41, iva: 1019551.86, impoconsumo: 0, discount: 0, surcharge: 0, total: 6385614.27,
    lines: [{ subtotal: 5366322.81, total: 5366322.81, quantity: 83.56, unit_value: 65100, discount: 73433.19 }],
  };
  it("ajusta el renglón al subtotal del encabezado y Siigo obtiene la misma base", () => {
    const r = normalizarCentavos(d)!;
    const l = r.data.lines[0]!;
    expect(l.subtotal).toBe(5366062.41);
    expect(Math.abs(l.quantity * l.unit_value - l.discount - 5366062.41)).toBeLessThan(0.01);
    expect(r.nota).toContain("renglón único ajustado");
  });
  it("si el IVA no confirma el encabezado, no toca nada", () => {
    expect(normalizarCentavos({ ...d, iva: 900000, total: 6266062.41 })).toBeNull();
  });
  it("con varios renglones no aplica esta regla", () => {
    const dos = { ...d, lines: [d.lines[0]!, d.lines[0]!] };
    expect(normalizarCentavos(dos)).toBeNull();
  });
});
