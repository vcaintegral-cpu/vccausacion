// Tipos del mapa de empresas: núcleo global + perfiles por empresa.
//
// Regla: el código del núcleo (src/lib, src/routes, src/components) es el mismo
// para todas las empresas. Lo que solo aplica a una o algunas empresas se declara
// aquí, en el perfil de cada empresa (src/empresas/<empresa>/perfil.ts), y el
// núcleo lo consulta con moduloActivo() / funcionActiva().

/** Módulos del menú lateral. Se pueden apagar por empresa en su perfil. */
export const MODULOS = {
  panel: { nombre: "Panel", ruta: "/panel" },
  causar: { nombre: "Causar factura", ruta: "/causar" },
  borradores: { nombre: "Borradores", ruta: "/borradores" },
  historial: { nombre: "Historial", ruta: "/facturas" },
  documentos_soporte: { nombre: "Documentos soporte", ruta: "/documentos-soporte" },
  pendientes_siigo: { nombre: "Pendientes Siigo", ruta: "/pendientes-siigo" },
  documentos: { nombre: "Documentos", ruta: "/documentos" },
  egresos: { nombre: "Egresos y pagos", ruta: "/egresos" },
  conciliacion: { nombre: "Conciliación bancaria", ruta: "/conciliacion" },
  conciliacion_dian: { nombre: "Conciliación DIAN", ruta: "/conciliacion-dian" },
  piloto: { nombre: "Piloto automático", ruta: "/piloto" },
  aprendizaje: { nombre: "Aprendizaje contable", ruta: "/aprendizaje" },
  fuentes: { nombre: "Fuentes de documentos", ruta: "/fuentes" },
  integraciones: { nombre: "Integraciones", ruta: "/integraciones" },
  administracion: { nombre: "Administración", ruta: "/admin" },
  empresas: { nombre: "Empresas", ruta: "/empresas" },
} as const;

export type ModuloId = keyof typeof MODULOS;

/** Módulos que ninguna empresa puede apagar (sin ellos no se podría administrar ni cambiar de empresa). */
export const MODULOS_PROTEGIDOS: readonly ModuloId[] = ["administracion", "empresas"];

/**
 * Definición de una función o comportamiento que puede variar por empresa.
 * - porDefecto: valor del núcleo global (aplica a todas las empresas, actuales y
 *   futuras, que no lo cambien en su perfil).
 * - agregada: fecha (AAAA-MM-DD) en que se creó, para trazabilidad.
 */
export type DefinicionFuncion = {
  descripcion: string;
  porDefecto: boolean;
  agregada: string;
};

/** Perfil de una empresa: solo contiene lo que la diferencia del núcleo global. */
export type PerfilEmpresa = {
  /** Nombre legal como aparece en la app. */
  nombre: string;
  /** NIT sin dígito de verificación, solo números. Es la llave del perfil. */
  nit: string;
  /** Dígito de verificación (se valida contra el NIT). */
  dv: string;
  /** Carpeta del perfil dentro de src/empresas. */
  carpeta: string;
  /** Módulos apagados o encendidos solo para esta empresa (lo que no aparece usa el valor global). */
  modulos?: Partial<Record<ModuloId, boolean>>;
  /** Funciones apagadas o encendidas solo para esta empresa (lo que no aparece usa el valor global). */
  funciones?: Record<string, boolean>;
  /** Categoría → código preferido únicamente para búsquedas de esa categoría. */
  productosPreferidosPorCategoria?: Record<string, string>;
  /**
   * Cuenta de débito por defecto de los egresos sin factura, por concepto (p. ej. gasto_bancario,
   * 4x1000, iva_bancario). Una regla enseñada en pantalla siempre manda; esto va antes del precedente.
   */
  cuentasEgresosPorConcepto?: Record<string, string>;
  /**
   * Cuenta de GASTO donde se causa el impuesto al consumo (INC) de las compras, en lugar de la cuenta por pagar de
   * impuesto configurada en Administración → Retenciones (p. ej. 24950103, que la empresa no usa). Una regla por
   * proveedor (inc_account) manda sobre esta.
   */
  cuentaImpoconsumoCompras?: string;
  /**
   * Orígenes de pago que la empresa concilia (cuentas bancarias y caja). Siempre aparecen en «Origen del pago → forma
   * de pago» de Egresos y pagos aunque el reporte del mes no traiga pagos de alguno, para poder asignarles su forma de
   * pago de Siigo y su cuenta de banco/caja.
   */
  origenesPago?: string[];
  /** Cuenta de ingreso de los rendimientos financieros (comprobante mensual por cuenta bancaria). */
  cuentaRendimientosFinancieros?: string;
  /**
   * Fecha (yyyy-MM-dd) desde la que el precedente de cada proveedor es claro y continuo: el motor de causación
   * verifica cuenta de gasto, IVA y retenciones contra sus compras desde esa fecha para dar confianza ALTA.
   */
  precedenteDesde?: string;
  /** Notas de contexto: software contable, particularidades, decisiones tomadas en el chat. */
  notas: string[];
};
