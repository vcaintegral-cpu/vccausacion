// PERFIL ESPECÍFICO: SOLUCIONES Y DISEÑOS (NIT 900.088.704-1)
// Solo lo que diferencia a esta empresa del núcleo global (src/empresas/global.ts).
// Sus datos contables (PUC, terceros, impuestos, Siigo) viven en la base de datos, aislados
// por company_id; no se copian aquí.
import type { PerfilEmpresa } from "@/empresas/tipos";

export const SOLUCIONES_Y_DISENOS: PerfilEmpresa = {
  nombre: "SOLUCIONES Y DISEÑOS",
  nit: "900088704",
  dv: "1",
  carpeta: "soluciones-y-disenos",
  modulos: {},
  productosPreferidosPorCategoria: { "Ferretería": "10182" },
  // Instrucción del 2026-11-21: el INC de las compras (p. ej. Colombia Móvil) va al gasto 51157101; la 24950103 no se usa.
  cuentaImpoconsumoCompras: "51157101",
  funciones: {
    producto_preferido_por_categoria: true,
    impuestos_excel_siigo: true,
    historial_solo_movimientos: true,
    historial_confianza_concepto: true,
    iva_de_costo_historial: true,
    producto_del_historial: true,
    servicios_como_producto_del_historial: true,
    historial_api_siigo: true,
    causar_con_motor_masivo: true,
    cuenta_gasto_en_borradores: true,
  },
  notas: [
    "Los impuestos se importan del reporte en Excel de Siigo (impuestos.xlsx, Hoja1): se conservan las cuatro cuentas de cada impuesto tal como están en el archivo.",
  ],
};
