import { describe, expect, it } from "vitest";
import { coincideBusquedaProducto } from "./product-search";
import { funcionActiva, perfilDeEmpresa } from "@/empresas/registro";

const productos = [
  { code: "10182", name: "Ferreteria", category: "Ferretería" },
  { code: "10001", name: "Tornillo", category: "Ferretería" },
  { code: "30010", name: "Grifería", category: "Baños ferretería" },
];
const buscar = (q: string, nit: string) => productos.filter((p) => coincideBusquedaProducto(p, q,
  funcionActiva(nit, "producto_preferido_por_categoria") ? perfilDeEmpresa(nit)?.productosPreferidosPorCategoria : undefined,
)).map((p) => p.code);

describe("búsqueda de Ferretería por empresa", () => {
  it("Soluciones y Diseños ofrece solo Ferreteria 10182 al buscar ferrete o la categoría", () => {
    for (const q of ["ferrete", "FERRE", "Ferretería"]) expect(buscar(q, "900088704")).toEqual(["10182"]);
  });
  it("no cambia la búsqueda de las demás empresas", () => {
    expect(buscar("ferrete", "900470166")).toEqual(["10182", "10001", "30010"]);
    expect(buscar("ferrete", "999999999")).toEqual(["10182", "10001", "30010"]);
  });
  it("conserva búsquedas por nombre y código y el catálogo completo sin búsqueda", () => {
    expect(buscar("Tornillo", "900088704")).toEqual(["10001"]);
    expect(buscar("10001", "900088704")).toEqual(["10001"]);
    expect(buscar("", "900088704")).toHaveLength(3);
  });
});