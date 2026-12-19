import { describe, expect, it } from "vitest";

import { nitDV } from "@/lib/purchase-excel";
import { PLANTILLA } from "@/empresas/_plantilla/perfil";
import { MODULOS_POR_DEFECTO } from "@/empresas/global";
import {
  PERFILES,
  diferenciasConGlobal,
  digitoVerificacion,
  funcionActiva,
  moduloActivo,
  perfilDeEmpresa,
  validarRegistro,
} from "@/empresas/registro";
import { MODULOS, type PerfilEmpresa } from "@/empresas/tipos";

describe("registro de empresas", () => {
  it("el registro actual no tiene errores (NIT, DV, duplicados, claves)", () => {
    expect(validarRegistro()).toEqual([]);
  });

  it("registra LED LIGHTS, BALLET y SOLUCIONES Y DISEÑOS con su DV DIAN", () => {
    expect(PERFILES.map((p) => [p.nombre, `${p.nit}-${p.dv}`])).toEqual([
      ["LED LIGHTS S.A.S.", "900470166-4"],
      ["CORPORACIÓN BALLET FOLCLÓRICO DE ANTIOQUIA", "800212838-7"],
      ["SOLUCIONES Y DISEÑOS", "900088704-1"],
    ]);
  });

  it("el DV coincide con el cálculo que ya usa la app", () => {
    for (const nit of ["900470166", "800212838", "901426172", "8277422"]) {
      expect(digitoVerificacion(nit)).toBe(nitDV(nit));
    }
  });

  it("reconoce el NIT en cualquier formato guardado en la app", () => {
    for (const nit of [
      "900470166",
      "900.470.166-4",
      "900470166-4",
      "9004701664",
      " 900.470.166 - 4 ",
    ]) {
      expect(perfilDeEmpresa(nit)?.carpeta).toBe("led-lights");
    }
    expect(perfilDeEmpresa("800212838")?.carpeta).toBe("ballet");
    // NIT que solo comparte el inicio, o vacío: no hay perfil (usa el núcleo global).
    expect(perfilDeEmpresa("9004701665")).toBeNull();
    expect(perfilDeEmpresa("900123456")).toBeNull();
    expect(perfilDeEmpresa(null)).toBeNull();
  });
});

describe("alcance global vs. empresa", () => {
  it("solo LED LIGHTS y SOLUCIONES Y DISEÑOS se apartan del núcleo global", () => {
    for (const p of PERFILES) {
      const dif = diferenciasConGlobal(p).map((d) => [d.tipo, d.clave, d.empresa]);
      expect(dif).toEqual(
        p.nit === "900470166"
          ? [
              ["módulo", "conciliacion_dian", true],
              ["función", "impoconsumo_al_gasto", true],
              ["función", "productos_inventario", true],
              ["función", "cargos_en_items", true],
              ["función", "iva_solo_descontable", true],
              ["función", "lector_consolidado_pagos", true],
              ["función", "compras_por_pagar", true],
              ["función", "pasarelas_pago", true],
              ["función", "reporte_conciliacion_firma", true],
              ["función", "drive_por_meses", true],
              ["función", "facturas_xml", true],
            ]
          : p.nit === "900088704"
            ? [
                ["función", "producto_preferido_por_categoria", true],
                ["función", "impuestos_excel_siigo", true],
                ["función", "historial_solo_movimientos", true],
                ["función", "historial_confianza_concepto", true],
                ["función", "iva_de_costo_historial", true],
                ["función", "producto_del_historial", true],
                ["función", "servicios_como_producto_del_historial", true],
                ["función", "historial_api_siigo", true],
                ["función", "causar_con_motor_masivo", true],
                ["función", "cuenta_gasto_en_borradores", true],
              ]
            : [],
      );
    }
    for (const modulo of Object.keys(MODULOS) as Array<keyof typeof MODULOS>) {
      // «Conciliación DIAN» (2026-12-09) solo está encendida en LED LIGHTS.
      expect(moduloActivo("900470166", modulo)).toBe(modulo === "conciliacion_dian" ? true : MODULOS_POR_DEFECTO[modulo]);
      expect(moduloActivo("999999999", modulo)).toBe(MODULOS_POR_DEFECTO[modulo]);
    }
  });

  it("una función inexistente nunca se enciende", () => {
    expect(funcionActiva("900470166", "no_existe" as never)).toBe(false);
  });

  it("detecta errores al registrar una empresa", () => {
    const mala: PerfilEmpresa = {
      ...PLANTILLA,
      nombre: "MALA",
      nit: "900470166",
      dv: "1",
      carpeta: "mala",
    };
    const errores = validarRegistro([...PERFILES, mala, { ...PLANTILLA }]);
    expect(errores).toEqual(
      expect.arrayContaining([
        "MALA: el DV de 900470166 es 4, no 1.",
        "NIT 900470166 repetido en LED LIGHTS S.A.S. y MALA.",
        "NOMBRE LEGAL DE LA EMPRESA: la plantilla no se registra; copia la carpeta.",
      ]),
    );
  });

  it("no permite apagar Administración ni Empresas, ni usar claves que no existen", () => {
    const p: PerfilEmpresa = {
      ...PLANTILLA,
      nombre: "X",
      nit: "901426172",
      dv: "6",
      carpeta: "x",
      modulos: { empresas: false, inventado: true } as never,
      funciones: { inventada: true },
    };
    expect(validarRegistro([p])).toEqual([
      'X: el módulo "empresas" no se puede apagar.',
      'X: el módulo "inventado" no existe.',
      'X: la función "inventada" no está definida en global.ts.',
    ]);
  });
});

describe("piloto automático para todas las empresas", () => {
  it("está disponible por defecto; el precedente reciente usa 6 meses salvo perfil propio", async () => {
    const { precedenteDesdeDe } = await import("./registro");
    expect(moduloActivo("999999999", "piloto")).toBe(true);
    expect(funcionActiva("999999999", "piloto_automatico")).toBe(true);
    expect(precedenteDesdeDe("900470166")).toBe("2026-04-01");
    expect(precedenteDesdeDe("999999999", new Date("2026-11-18T12:00:00Z"))).toBe("2026-05-01");
  });
});
