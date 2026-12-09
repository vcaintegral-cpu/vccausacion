import { describe, expect, it } from "vitest";
import { esServicioPorDescripcion } from "./producto-coincidencia";

describe("esServicioPorDescripcion", () => {
  it("reconoce fletes y otros servicios", () => {
    for (const d of ["Servicio - Flete", "FLETE BOGOTA MEDELLIN", "Transporte de carga", "Descargue de mercancía", "Domicilio", "Honorarios profesionales", "Servicio de instalación", "Arrendamiento bodega"])
      expect(esServicioPorDescripcion(d), d).toBe(true);
  });
  it("no confunde productos", () => {
    for (const d of ["Ceramica-Piso", "VIDRIO TEMPLADO 8 MM", "Cinta doble faz poliester rojo 12mm", "Ducha Sencilla Circular Grival", "", null])
      expect(esServicioPorDescripcion(d as string | null), String(d)).toBe(false);
  });
});
