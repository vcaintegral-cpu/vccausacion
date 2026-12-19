import { describe, expect, it } from "vitest";
import { esServicioPorDescripcion, permiteProductoDelHistorial } from "./producto-coincidencia";
import { funcionActiva } from "@/empresas/registro";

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

describe("servicios como producto del proveedor — alcance Soluciones y Diseños", () => {
  it.each(["Servicio de corte", "Enchape de canto", "Zunchado", "Acarreo", "Servicio - Flete"])(
    "%s puede usar Maderas cuando el historial resuelve ese producto en S&D",
    (descripcion) => {
      expect(permiteProductoDelHistorial(descripcion, funcionActiva("900088704", "servicios_como_producto_del_historial"))).toBe(true);
    },
  );
  it.each(["900470166", "800212838", "999999999", null])("no cambia los servicios de la empresa %s", (nit) => {
    const activa = funcionActiva(nit, "servicios_como_producto_del_historial");
    expect(activa).toBe(false);
    expect(permiteProductoDelHistorial("Servicio - Flete", activa)).toBe(false);
    expect(permiteProductoDelHistorial("Acarreo", activa)).toBe(false);
    expect(permiteProductoDelHistorial("Maderas", activa)).toBe(true);
  });
});
