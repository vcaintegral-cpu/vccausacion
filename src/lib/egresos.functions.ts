// Egresos y recibos de pago (RP) en Siigo — funciones de servidor (núcleo global).
import { createServerFn } from "@tanstack/react-start";
import type { SupabaseClient } from "@supabase/supabase-js";

import { requireSupabaseAuth } from "@/integrations/supabase/auth-middleware";
import { erroresAntesDeEnviar, nitSinDv, payloadRecibo, type Propuesta } from "@/lib/egresos";
import { compraEditada, type DocCompra } from "@/lib/egresos-diferencias";

type Resumen = { message: string };

/** Lee las cuentas por pagar de Siigo (saldos por factura) y vuelve a proponer el mes. */
export const egresosSincronizarCxP = createServerFn({ method: "POST" })
  .middleware([requireSupabaseAuth])
  .inputValidator((input: { companyId: string; periodo?: string | null }) => {
    if (!input?.companyId) throw new Error("companyId requerido");
    return input;
  })
  .handler(async ({ data, context }) => {
    const { sincronizarCxP, proponerPeriodo } = await import("./egresos.server");
    const r = await sincronizarCxP(context.supabase, data.companyId);
    const p = data.periodo
      ? await proponerPeriodo(context.supabase, data.companyId, data.periodo)
      : null;
    return { ...r, propuesta: p };
  });

/** Carga manual del reporte de pagos (mismo lector que la revisión automática de Drive). */
export const egresosImportarReporte = createServerFn({ method: "POST" })
  .middleware([requireSupabaseAuth])
  .inputValidator((input: { companyId: string; nombre: string; base64: string }) => {
    if (!input?.companyId || !input.base64) throw new Error("Falta el archivo.");
    return input;
  })
  .handler(async ({ data, context }) => {
    const { funcionActiva } = await import("@/empresas/registro");
    const { data: empresa } = await context.supabase
      .from("companies")
      .select("nit")
      .eq("id", data.companyId)
      .single();
    if (!funcionActiva(empresa?.nit, "lector_consolidado_pagos"))
      throw new Error(
        "Esta empresa aún no tiene configurado el lector de su reporte de pagos; hay que validarlo con su formato.",
      );
    const { leerConsolidadoPagos } = await import("./lector-consolidado-pagos");
    const bytes = Uint8Array.from(atob(data.base64), (c) => c.charCodeAt(0));
    const lectura = leerConsolidadoPagos(bytes, data.nombre);
    const { guardarLectura, proponerPeriodo, sugerirBancos } = await import("./egresos.server");
    const g = await guardarLectura(context.supabase, data.companyId, lectura, data.nombre);
    const bancos = await sugerirBancos(
      context.supabase,
      data.companyId,
      lectura.egresos.map((e) => e.cuenta ?? ""),
    );
    const p = await proponerPeriodo(context.supabase, data.companyId, g.periodo!);
    return {
      ...g,
      ...p,
      bancosSugeridos: bancos,
      advertencias: lectura.advertencias,
      ingresosOmitidos: lectura.ingresos,
    };
  });

/** Vuelve a proponer los egresos del mes (después de enseñar una regla o sincronizar CxP). */
export const egresosProponer = createServerFn({ method: "POST" })
  .middleware([requireSupabaseAuth])
  .inputValidator((input: { companyId: string; periodo: string }) => {
    if (!input?.companyId || !input.periodo) throw new Error("companyId y periodo requeridos");
    return input;
  })
  .handler(async ({ data, context }) => {
    const { proponerPeriodo } = await import("./egresos.server");
    return proponerPeriodo(context.supabase, data.companyId, data.periodo);
  });

/** Origen de pago (CORRIENTE, AHORROS, EFECTIVO…) → forma de pago de Siigo y cuenta de banco/caja. */
export const egresosGuardarBanco = createServerFn({ method: "POST" })
  .middleware([requireSupabaseAuth])
  .inputValidator(
    (input: {
      companyId: string;
      etiqueta: string;
      paymentTypeId: string | null;
      cuentaBanco: string | null;
      periodo?: string | null;
    }) => {
      if (!input?.companyId || !input.etiqueta?.trim())
        throw new Error("Falta el origen del pago.");
      return input;
    },
  )
  .handler(async ({ data, context }) => {
    const patron = data.etiqueta.trim().toUpperCase();
    const { error } = await context.supabase.from("egreso_reglas").upsert(
      {
        company_id: data.companyId,
        clase: "banco",
        patron,
        payment_type_id: data.paymentTypeId,
        cuenta_banco: data.cuentaBanco,
        notas: null,
      },
      { onConflict: "company_id,clase,patron" },
    );
    if (error) throw new Error(error.message);
    if (data.periodo) {
      const { proponerPeriodo } = await import("./egresos.server");
      return proponerPeriodo(context.supabase, data.companyId, data.periodo);
    }
    return null;
  });

/**
 * Corrección de la usuaria en un egreso: tipo, tercero, facturas o cuenta. Queda «aprobado»
 * si está completo. Con `aprender`, el concepto del pago se recuerda y los demás pagos del
 * mes con el mismo concepto se vuelven a proponer.
 */
export const egresosGuardarEdicion = createServerFn({ method: "POST" })
  .middleware([requireSupabaseAuth])
  .inputValidator((input: { egresoId: string; propuesta: Propuesta; aprender?: boolean }) => {
    if (!input?.egresoId || !input.propuesta?.tipo) throw new Error("Datos incompletos.");
    return input;
  })
  .handler(async ({ data, context }) => {
    const db = context.supabase;
    const { data: f, error } = await db
      .from("egresos")
      .select("*")
      .eq("id", data.egresoId)
      .single();
    if (error || !f) throw new Error(error?.message ?? "Egreso no encontrado.");
    if (f.siigo_id)
      throw new Error(
        `Este egreso ya está en Siigo (${f.siigo_nombre ?? f.siigo_id}); no se modifica.`,
      );
    const p: Propuesta = {
      ...data.propuesta,
      terceroNit: data.propuesta.terceroNit ? nitSinDv(data.propuesta.terceroNit) : null,
      // Solo los RP detallados de gastos bancarios van agrupados por banco.
      grupo: data.propuesta.tipo === "detallado" ? (data.propuesta.grupo ?? null) : null,
    };
    if (p.tipo === "detallado" && p.cuentas.length === 0) {
      // La usuaria eligió la cuenta débito: se arma el par débito/banco.
      throw new Error("Elige la cuenta débito del recibo detallado.");
    }
    // Ajuste al peso del pago de facturas: se recalcula aquí con las cuentas de la empresa.
    if (p.tipo === "pago_facturas") {
      const { cargarAjustes, saldosVigentes } = await import("./egresos.server");
      const { diferenciaDelPago, netoLineas, refrescarSaldos } = await import("./egresos");
      // Saldos vigentes de las facturas (CxP sincronizadas), no los que traía la pantalla.
      p.items = refrescarSaldos(p, await saldosVigentes(db, f.company_id, p.items)).propuesta.items;
      const ajustes = await cargarAjustes(db, f.company_id);
      // Líneas adicionales escritas por la usuaria: solo las que tienen cuenta y valor.
      p.lineas = (p.lineas ?? [])
        .map((l) => ({
          ...l,
          code: String(l.code ?? "").replace(/\D/g, ""),
          valor: Math.round(Number(l.valor || 0) * 100) / 100,
        }))
        .filter((l) => l.code || l.valor);
      const suma = p.items.reduce((s, i) => s + Number(i.valor || 0), 0) + netoLineas(p.lineas);
      // Diferencia con el banco: ajuste al peso hasta el tope; si se pagó de más por encima
      // del tope, el excedente queda como anticipo al proveedor (cuenta 1330…).
      const dif = diferenciaDelPago(Number(f.valor), suma, ajustes);
      p.ajuste = dif.ajuste;
      p.anticipo = p.items.length ? dif.anticipo : null;
      const detallado = !!(p.ajuste || p.anticipo || p.lineas.length);
      p.cuentaCxp = detallado ? ajustes.cxp : null;
      if (detallado && !p.cuentaBanco) {
        const { data: regla } = await db
          .from("egreso_reglas")
          .select("cuenta_banco")
          .eq("company_id", f.company_id)
          .eq("clase", "banco")
          .eq(
            "patron",
            String(f.cuenta_etiqueta ?? "")
              .toUpperCase()
              .trim(),
          )
          .maybeSingle();
        p.cuentaBanco = regla?.cuenta_banco ?? null;
      }
    } else {
      p.ajuste = null;
      p.anticipo = null;
      p.lineas = null;
    }
    const errores =
      p.tipo === "omitir"
        ? []
        : erroresAntesDeEnviar({ valor: Number(f.valor), fecha: String(f.fecha).slice(0, 10) }, p);
    const estado = p.tipo === "omitir" ? "omitido" : errores.length ? "por_revisar" : "aprobado";
    const { error: e2 } = await db
      .from("egresos")
      .update({
        tipo: p.tipo,
        propuesta: { ...p, listo: errores.length === 0, motivos: errores },
        estado,
        motivos: errores,
        tercero_nit: p.terceroNit,
        editado_por_usuaria: true,
      })
      .eq("id", f.id)
      .is("siigo_id", null);
    if (e2) throw new Error(e2.message);
    let reprop: { total: number; listos: number; porRevisar: number } | null = null;
    if (data.aprender) {
      const { aprenderDeEdicion, proponerPeriodo } = await import("./egresos.server");
      const patron = await aprenderDeEdicion(db, f.company_id, f as never, p);
      if (patron) reprop = await proponerPeriodo(db, f.company_id, f.period);
    }
    return { estado, errores, repropuestos: reprop };
  });

/** Aprueba (o devuelve a revisión) varios egresos listos. */
export const egresosAprobar = createServerFn({ method: "POST" })
  .middleware([requireSupabaseAuth])
  .inputValidator((input: { ids: string[]; aprobar: boolean }) => {
    if (!input?.ids?.length) throw new Error("No hay egresos seleccionados.");
    return input;
  })
  .handler(async ({ data, context }) => {
    const { data: filas, error } = await context.supabase
      .from("egresos")
      .update({ estado: data.aprobar ? "aprobado" : "listo" })
      .in("id", data.ids)
      .in("estado", data.aprobar ? ["listo"] : ["aprobado"])
      .is("siigo_id", null)
      .select("id");
    if (error) throw new Error(error.message);
    return { cambiados: (filas ?? []).length };
  });

type ResultadoEnvio = {
  ok: boolean;
  siigoNombre: string | null;
  message: string;
  /** Rechazo de validación (de la herramienta o de Siigo 4xx): propio de ese recibo. */
  validacion?: boolean;
};

/**
 * Crea en Siigo el recibo de pago/egreso de un egreso aprobado. Una sola vez: bloqueo
 * contra doble envío y un egreso con identidad de Siigo nunca se reenvía (trigger).
 */
export const egresosEnviar = createServerFn({ method: "POST" })
  .middleware([requireSupabaseAuth])
  .inputValidator((input: { egresoId: string; documentId?: number | null }) => {
    if (!input?.egresoId) throw new Error("egresoId requerido");
    return input;
  })
  .handler(async ({ data, context }): Promise<ResultadoEnvio> =>
    egresosEnviarCore(
      context.supabase as unknown as SupabaseClient,
      data.egresoId,
      data.documentId ?? null,
    ),
  );

/**
 * Crea en Siigo el recibo de pago de un egreso aprobado (misma lógica de «Enviar» de Egresos, con sus
 * validaciones y el bloqueo contra doble envío). La usa también el piloto automático.
 */
/** Descuenta del saldo local de las CxP lo pagado en el recibo (se confirma en la próxima sincronización). */
async function descontarSaldoLocalCxp(
  db: SupabaseClient,
  companyId: string,
  p: Propuesta,
): Promise<void> {
  if (p.tipo !== "pago_facturas") return;
  for (const i of p.items) {
    const nuevo = Math.round((i.saldo - i.valor) * 100) / 100;
    if (nuevo <= 0.009)
      await db
        .from("siigo_cuentas_por_pagar")
        .delete()
        .eq("company_id", companyId)
        .eq("prefix", i.prefix)
        .eq("consecutive", i.consecutive)
        .eq("quote", i.quote);
    else
      await db
        .from("siigo_cuentas_por_pagar")
        .update({ balance: nuevo })
        .eq("company_id", companyId)
        .eq("prefix", i.prefix)
        .eq("consecutive", i.consecutive)
        .eq("quote", i.quote);
  }
}

export async function egresosEnviarCore(
  db: SupabaseClient,
  egresoId: string,
  documentIdEntrada: number | null,
): Promise<ResultadoEnvio> {
  const { data: f, error } = await db.from("egresos").select("*").eq("id", egresoId).single();
  if (error || !f) throw new Error(error?.message ?? "Egreso no encontrado.");
  if (f.siigo_id)
    return {
      ok: true,
      siigoNombre: f.siigo_nombre,
      message: `Ya está en Siigo (${f.siigo_nombre ?? f.siigo_id}); no se reenvía.`,
    };
  if (f.estado !== "aprobado") throw new Error("Solo se envían egresos aprobados.");
  if ((f.propuesta as { grupo?: string | null } | null)?.grupo)
    throw new Error(
      "Este gasto bancario va en el RP único del banco del mes: envíalo desde «RP de gastos bancarios».",
    );
  let p = f.propuesta as unknown as Propuesta;
  if (p.tipo === "pago_facturas") {
    // Antes de enviar se valida contra los saldos vigentes de las CxP.
    const { saldosVigentes } = await import("./egresos.server");
    const { refrescarSaldos } = await import("./egresos");
    p = refrescarSaldos(p, await saldosVigentes(db, f.company_id, p.items)).propuesta;
  }
  const movimiento = {
    fecha: String(f.fecha).slice(0, 10),
    descripcion: f.descripcion,
    relacion: f.relacion,
    valor: Number(f.valor),
  };
  const errores = erroresAntesDeEnviar(movimiento, p);
  if (errores.length) {
    await db
      .from("egresos")
      .update({ estado: "por_revisar", motivos: errores, propuesta: p as never })
      .eq("id", f.id)
      .is("siigo_id", null);
    return { ok: false, siigoNombre: null, message: errores.join(" "), validacion: true };
  }

  const { siigoGet, siigoPostConImpuestos, siigoUseCompany } = await import("./siigo.server");
  const { aprenderImpuestoCuenta } = await import("./egresos.server");
  await siigoUseCompany(f.company_id);
  let documentId = documentIdEntrada;
  if (!documentId) {
    type Doc = { id?: number; active?: boolean };
    const docs = await siigoGet<Doc[] | { results?: Doc[] }>("/v1/document-types?type=RP");
    const activos = (Array.isArray(docs) ? docs : (docs.results ?? [])).filter(
      (d) => d.id && d.active !== false,
    );
    if (activos.length !== 1)
      throw new Error(
        activos.length
          ? "La empresa tiene varios tipos de recibo de pago en Siigo: elige cuál usar."
          : "La empresa no tiene un tipo de recibo de pago (RP) activo en Siigo.",
      );
    documentId = Number(activos[0]!.id);
  }
  const { impuestosParaCuentas } = await import("./egresos.server");
  const { payloadAnticipo, cuentasConImpuesto } = await import("./egresos");
  // Cuentas de impuestos del recibo (incluidas las 1355 de retenciones que nos practicaron):
  // Siigo exige su «tax.id».
  const { mapa: impuestos } = await impuestosParaCuentas(db, f.company_id, cuentasConImpuesto(p));
  const ref = String(f.id).slice(0, 8);
  // Uno o dos recibos: el de las facturas/cuentas y, si hay excedente, el de anticipo.
  const partes: Array<{ parte: "pago" | "anticipo"; payload: Record<string, unknown> }> = [];
  const valorPrincipal =
    Number(f.valor) - (p.tipo === "pago_facturas" ? Number(p.anticipo?.valor ?? 0) : 0);
  if (valorPrincipal > 0.009)
    partes.push({
      parte: "pago",
      payload: payloadRecibo(movimiento, p, documentId, ref, impuestos),
    });
  const anticipo = payloadAnticipo(movimiento, p, documentId, ref);
  if (anticipo) partes.push({ parte: "anticipo", payload: anticipo });
  // Recibos ya creados en un intento anterior (no se vuelven a crear).
  const previo = (f.siigo_payload ?? {}) as {
    creados?: Array<{ parte: string; id: string; nombre: string | null }>;
  };
  const creados = [...(previo.creados ?? [])];

  // Bloqueo contra doble envío.
  const { data: bloqueado } = await db
    .from("egresos")
    .update({
      estado: "enviando",
      siigo_error: null,
      siigo_payload: { partes, creados } as never,
    })
    .eq("id", f.id)
    .eq("estado", "aprobado")
    .is("siigo_id", null)
    .select("id");
  if (!bloqueado?.length) throw new Error("Este egreso ya se está enviando a Siigo.");

  try {
    for (const parte of partes) {
      if (creados.some((c) => c.parte === parte.parte)) continue;
      const res = await siigoPostConImpuestos<{ id?: string; name?: string }>(
        "/v1/payment-receipts",
        parte.payload,
        (cuenta, taxId) => aprenderImpuestoCuenta(db, f.company_id, cuenta, taxId),
      );
      if (!res?.id) throw new Error("Siigo no devolvió el identificador del recibo.");
      let nombre = res.name ?? null;
      try {
        const leido = await siigoGet<{ name?: string }>(
          `/v1/payment-receipts/${encodeURIComponent(res.id)}`,
        );
        nombre = leido?.name ?? nombre;
      } catch {
        /* la lectura de verificación es opcional */
      }
      creados.push({ parte: parte.parte, id: String(res.id), nombre });
      // Se guarda cada recibo creado de inmediato: un reintento no lo vuelve a crear.
      await db
        .from("egresos")
        .update({ siigo_payload: { partes, creados } as never })
        .eq("id", f.id);
    }
    const nombres = creados.map((c) => c.nombre ?? c.id).join(" + ");
    await db
      .from("egresos")
      .update({
        estado: "enviado",
        siigo_id: creados[0]!.id,
        siigo_nombre: nombres,
        enviado_at: new Date().toISOString(),
        siigo_error: null,
      })
      .eq("id", f.id);
    // Saldo local de las CxP pagadas (se confirma en la próxima sincronización).
    await descontarSaldoLocalCxp(db, f.company_id, p);
    return { ok: true, siigoNombre: nombres, message: `Recibo ${nombres} creado en Siigo.` };
  } catch (e) {
    const msg = e instanceof Error ? e.message : String(e);
    // Respuesta perdida (red): el recibo pudo crearse; no se reintenta solo.
    // 409 «duplicated_document»: Siigo dice que ya existe un recibo igual; puede ser
    // este mismo pago creado en un intento anterior, así que se verifica antes de reintentar.
    const incierto =
      /\b409\b|duplicated_document/.test(msg) || !/\b(400|401|403|404|422)\b/.test(msg);
    // «items[N].tax.id is required»: la cuenta de esa línea está vinculada a un impuesto.
    const sinImpuesto = /items\[(\d+)\]\.tax\.id/.exec(msg);
    const lineaImpuesto = sinImpuesto
      ? (() => {
          const items = (partes[creados.length]?.payload["items"] ?? []) as Array<{
            account?: { code?: string };
          }>;
          const code = items[Number(sinImpuesto[1])]?.account?.code;
          return code
            ? `La cuenta ${code} está vinculada a un impuesto en Siigo y Siigo no aceptó ninguno de los impuestos activos de ese tipo. En Siigo (Configuración → Impuestos), revisa que exista activo el impuesto cuya cuenta contable de ventas sea ${code} (p. ej. «Retención en la fuente tarjetas 1,5%»), o escoge otra cuenta 1355 que sí esté vinculada. `
            : "";
        })()
      : "";
    const parcial = creados.length
      ? `Ya se creó en Siigo ${creados.map((c) => `${c.nombre ?? c.id} (${c.parte === "pago" ? "facturas" : "anticipo"})`).join(", ")}; al reintentar solo se crea lo que falta. `
      : "";
    await db
      .from("egresos")
      .update({
        estado: "error",
        siigo_payload: { partes, creados } as never,
        siigo_error:
          lineaImpuesto +
          parcial +
          (incierto
            ? "Respuesta de Siigo incierta: verifica en Siigo si el recibo se creó antes de reintentar. "
            : "") +
          msg.slice(0, 1600),
      })
      .eq("id", f.id)
      .is("siigo_id", null);
    return { ok: false, siigoNombre: null, message: msg };
  }
}

/** Devuelve a «aprobado» un egreso con error de Siigo, para reintentarlo después de revisar. */
export const egresosReintentar = createServerFn({ method: "POST" })
  .middleware([requireSupabaseAuth])
  .inputValidator((input: { egresoId: string }) => {
    if (!input?.egresoId) throw new Error("egresoId requerido");
    return input;
  })
  .handler(async ({ data, context }): Promise<Resumen> => {
    const { error } = await context.supabase
      .from("egresos")
      .update({ estado: "aprobado" })
      .eq("id", data.egresoId)
      .eq("estado", "error")
      .is("siigo_id", null);
    if (error) throw new Error(error.message);
    return { message: "Listo para reintentar." };
  });

// ---------------------------------------------------------------------------
// Diferencias entre el pago y la CxP (retenciones) — todas las empresas
// ---------------------------------------------------------------------------
export type DiferenciaItem = {
  prefix: string;
  consecutive: number;
  quote: number;
  factura: string | null;
  compraId: string | null;
  compraNombre: string;
  saldo: number;
  pagado: number;
  diferencia: number;
  causas: import("./egresos-diferencias").CausaDiferencia[];
  error?: string;
};

async function catalogoRetenciones(
  db: Parameters<typeof import("./egresos.server").cargarContexto>[0],
  companyId: string,
) {
  const { data } = await db
    .from("tax_rates")
    .select("siigo_id, kind, name, rate, active")
    .eq("company_id", companyId)
    .in("kind", ["retefuente", "reteiva", "reteica"]);
  return (
    (data ?? []) as Array<{
      siigo_id: string | null;
      kind: string;
      name: string;
      rate: number;
      active: boolean;
    }>
  )
    .filter((t) => t.siigo_id && t.active !== false && Number(t.rate) > 0)
    .map((t) => ({
      siigoId: String(t.siigo_id),
      kind: t.kind as "retefuente" | "reteiva" | "reteica",
      name: t.name,
      rate: Number(t.rate),
    }));
}

async function idCompraSiigo(
  db: Parameters<typeof import("./egresos.server").cargarContexto>[0],
  companyId: string,
  item: { prefix: string; consecutive: number; quote: number },
): Promise<string | null> {
  const { data: cxp } = await db
    .from("siigo_cuentas_por_pagar")
    .select("siigo_purchase_id")
    .eq("company_id", companyId)
    .eq("prefix", item.prefix)
    .eq("consecutive", item.consecutive)
    .eq("quote", item.quote)
    .maybeSingle();
  if (cxp?.siigo_purchase_id) return cxp.siigo_purchase_id;
  const { data: inv } = await db
    .from("invoices")
    .select("siigo_id")
    .eq("company_id", companyId)
    .eq("siigo_number", `${item.prefix}-${item.consecutive}`)
    .not("siigo_id", "is", null)
    .limit(1)
    .maybeSingle();
  return inv?.siigo_id ?? null;
}

/** Lee las compras en Siigo de las facturas cuyo pago no cuadra con la CxP y calcula a qué se debe. */
export const egresosAnalizarDiferencia = createServerFn({ method: "POST" })
  .middleware([requireSupabaseAuth])
  .inputValidator((input: { egresoId: string }) => {
    if (!input?.egresoId) throw new Error("egresoId requerido");
    return input;
  })
  .handler(async ({ data, context }): Promise<{ diferencias: DiferenciaItem[] }> => {
    const db = context.supabase;
    const { data: f, error } = await db
      .from("egresos")
      .select("*")
      .eq("id", data.egresoId)
      .single();
    if (error || !f) throw new Error(error?.message ?? "Egreso no encontrado.");
    if (f.siigo_id) throw new Error("Este egreso ya está en Siigo.");
    const p = f.propuesta as unknown as Propuesta & { diferencias?: DiferenciaItem[] };
    const items = (p.items ?? []).filter((i) => Math.abs(Number(i.valor) - Number(i.saldo)) > 1);
    if (!items.length) return { diferencias: [] };

    const { explicarDiferencia, compraDeSiigo } = await import("./egresos-diferencias");
    const { conceptoDe } = await import("./egresos");
    const catalogo = await catalogoRetenciones(db, f.company_id);
    // Gastos bancarios del mismo día y origen, y anticipos ya enviados al proveedor.
    const { data: mismoDia } = await db
      .from("egresos")
      .select("valor, relacion, descripcion, aplicacion")
      .eq("company_id", f.company_id)
      .eq("fecha", f.fecha)
      .eq("cuenta_etiqueta", f.cuenta_etiqueta ?? "")
      .neq("id", f.id);
    const gastos = (
      (mismoDia ?? []) as Array<{
        valor: number;
        relacion: string | null;
        descripcion: string | null;
        aplicacion: string | null;
      }>
    )
      .filter((g) => ["gasto_bancario", "iva_bancario", "4x1000"].includes(conceptoDe(g)?.id ?? ""))
      .map((g) => Number(g.valor));
    const { data: ants } = p.terceroNit
      ? await db
          .from("egresos")
          .select("valor")
          .eq("company_id", f.company_id)
          .eq("tipo", "anticipo")
          .eq("tercero_nit", p.terceroNit)
          .not("siigo_id", "is", null)
      : { data: [] };
    const anticipos = ((ants ?? []) as Array<{ valor: number }>).map((a) => Number(a.valor));

    const { siigoGet, siigoUseCompany } = await import("./siigo.server");
    await siigoUseCompany(f.company_id);
    const diferencias: DiferenciaItem[] = [];
    for (const it of items) {
      const compraNombre = `${it.prefix}-${it.consecutive}`;
      const base: DiferenciaItem = {
        prefix: it.prefix,
        consecutive: it.consecutive,
        quote: it.quote,
        factura: it.factura,
        compraId: null,
        compraNombre,
        saldo: Number(it.saldo),
        pagado: Number(it.valor),
        diferencia: 0,
        causas: [],
      };
      try {
        const compraId = await idCompraSiigo(db, f.company_id, it);
        let compra = null;
        if (compraId) {
          const doc = await siigoGet<DocCompra>(`/v1/purchases/${encodeURIComponent(compraId)}`);
          compra = compraDeSiigo(doc, catalogo);
          if (!compra.nombre) compra.nombre = compraNombre;
        }
        const r = explicarDiferencia({
          saldo: Number(it.saldo),
          pagado: Number(it.valor),
          compra,
          catalogo,
          gastosBancariosMismoDia: gastos,
          anticipos,
          instruccion: [f.aplicacion, f.observaciones].filter(Boolean).join(" "),
        });
        diferencias.push({
          ...base,
          compraId,
          diferencia: r.diferencia,
          causas: r.causas,
          ...(compraId
            ? {}
            : {
                error:
                  "No se encontró la compra en Siigo: sincroniza las CxP para traer su identificador.",
              }),
        });
      } catch (e) {
        diferencias.push({
          ...base,
          diferencia: Number(it.saldo) - Number(it.valor),
          error: e instanceof Error ? e.message : String(e),
        });
      }
    }
    await db
      .from("egresos")
      .update({ propuesta: { ...p, diferencias } as never })
      .eq("id", f.id)
      .is("siigo_id", null);
    return { diferencias };
  });

/**
 * Corrige la retención de la compra en Siigo (con la confirmación de la usuaria), la vuelve
 * a leer para verificarla, actualiza las CxP del proveedor y vuelve a proponer el pago.
 */
export const egresosCorregirCompra = createServerFn({ method: "POST" })
  .middleware([requireSupabaseAuth])
  .inputValidator(
    (input: { egresoId: string; compraId: string; causaIndex: number; confirmado: boolean }) => {
      if (!input?.egresoId || !input.compraId || input.causaIndex == null)
        throw new Error("Datos incompletos.");
      if (input.confirmado !== true)
        throw new Error("La corrección en Siigo requiere tu confirmación.");
      return input;
    },
  )
  .handler(async ({ data, context }): Promise<{ ok: boolean; message: string }> => {
    const db = context.supabase;
    const { data: f, error } = await db
      .from("egresos")
      .select("*")
      .eq("id", data.egresoId)
      .single();
    if (error || !f) throw new Error(error?.message ?? "Egreso no encontrado.");
    if (f.siigo_id) throw new Error("Este egreso ya está en Siigo.");
    const p = f.propuesta as unknown as Propuesta & { diferencias?: DiferenciaItem[] };
    const dif = (p.diferencias ?? []).find((d) => d.compraId === data.compraId);
    const causa = dif?.causas[data.causaIndex];
    if (!dif || !causa?.accion)
      throw new Error(
        "Primero analiza la diferencia; esta causa no tiene una corrección de retención.",
      );

    const { siigoGet, siigoPut, siigoUseCompany } = await import("./siigo.server");
    await siigoUseCompany(f.company_id);
    const doc = await siigoGet<DocCompra>(`/v1/purchases/${encodeURIComponent(data.compraId)}`);
    // La compra no debe haber cambiado desde el análisis (otro pago, otra edición).
    const saldoActual = Number(doc.balance ?? dif.saldo);
    if (Math.abs(saldoActual - dif.saldo) > 1)
      throw new Error(
        `El saldo de ${dif.compraNombre} cambió en Siigo (${saldoActual}); vuelve a sincronizar y analizar.`,
      );
    const cuerpo = compraEditada(doc, causa.accion);
    try {
      await siigoPut(`/v1/purchases/${encodeURIComponent(data.compraId)}`, cuerpo);
    } catch (e) {
      return {
        ok: false,
        message: `Siigo no aceptó la corrección (la compra quedó igual): ${e instanceof Error ? e.message : String(e)}`,
      };
    }
    // Lectura de verificación.
    const { compraDeSiigo } = await import("./egresos-diferencias");
    const catalogo = await catalogoRetenciones(db, f.company_id);
    const leido = compraDeSiigo(
      await siigoGet<DocCompra>(`/v1/purchases/${encodeURIComponent(data.compraId)}`),
      catalogo,
    );
    const presentes = new Set(leido.retenciones.map((r) => r.siigoId));
    const verificado = causa.accion.impuestos.every((t) =>
      causa.accion!.tipo === "agregar" ? presentes.has(t.siigoId) : !presentes.has(t.siigoId),
    );
    const detalle = `${causa.accion.tipo === "agregar" ? "Agregada" : "Quitada"} ${causa.accion.impuestos.map((t) => `${t.name} (${t.valor.toLocaleString("es-CO")})`).join(" + ")} en ${dif.compraNombre}`;

    const { sincronizarCxP, proponerPeriodo } = await import("./egresos.server");
    const nit = p.terceroNit ?? null;
    if (nit) await sincronizarCxP(db, f.company_id, { soloNit: nit });
    await db
      .from("egresos")
      .update({
        editado_por_usuaria: false,
        estado: "por_revisar",
        propuesta: {
          ...p,
          diferencias: [],
          notas: [...(p.notas ?? []), `Corrección en Siigo: ${detalle}.`],
        } as never,
      })
      .eq("id", f.id)
      .is("siigo_id", null);
    await proponerPeriodo(db, f.company_id, f.period);
    return {
      ok: verificado,
      message: verificado
        ? `${detalle}. CxP del proveedor actualizada y el pago vuelto a proponer.`
        : `Siigo aceptó la edición pero la lectura no muestra el cambio esperado en ${dif.compraNombre}; revísala en Siigo.`,
    };
  });

/** Tipo de recibo de pago (RP) activo de la empresa en Siigo (debe ser uno solo). */
async function tipoReciboPago(): Promise<number> {
  const { siigoGet } = await import("./siigo.server");
  type Doc = { id?: number; active?: boolean };
  const docs = await siigoGet<Doc[] | { results?: Doc[] }>("/v1/document-types?type=RP");
  const activos = (Array.isArray(docs) ? docs : (docs.results ?? [])).filter(
    (d) => d.id && d.active !== false,
  );
  if (activos.length !== 1)
    throw new Error(
      activos.length
        ? "La empresa tiene varios tipos de recibo de pago en Siigo: elige cuál usar."
        : "La empresa no tiene un tipo de recibo de pago (RP) activo en Siigo.",
    );
  return Number(activos[0]!.id);
}

/**
 * RP único del mes con los gastos bancarios (comisiones, IVA bancario, 4x1000) de una
 * cuenta bancaria. Todos los movimientos del grupo deben estar listos o aprobados; quedan
 * con la misma identidad de Siigo y no se reenvían.
 */
export const egresosEnviarGrupoBancario = createServerFn({ method: "POST" })
  .middleware([requireSupabaseAuth])
  .inputValidator((input: { companyId: string; periodo: string; grupo: string }) => {
    if (
      !input?.companyId ||
      !/^\d{4}-\d{2}$/.test(input.periodo ?? "") ||
      !input.grupo?.startsWith("bancario|")
    )
      throw new Error("Empresa, mes y banco requeridos.");
    return input;
  })
  .handler(async ({ data, context }) =>
    egresosEnviarGrupoBancarioCore(context.supabase as unknown as SupabaseClient, data),
  );

/** RP único de gastos bancarios del mes de un banco (misma lógica del botón; la usa también el piloto). */
export async function egresosEnviarGrupoBancarioCore(
  db: SupabaseClient,
  data: { companyId: string; periodo: string; grupo: string },
): Promise<{ ok: boolean; siigoNombre: string | null; message: string }> {
  const { data: filas, error } = await db
    .from("egresos")
    .select("id, fecha, descripcion, valor, estado, propuesta, siigo_id")
    .eq("company_id", data.companyId)
    .eq("period", data.periodo)
    .eq("propuesta->>grupo", data.grupo)
    .order("fecha");
  if (error) throw new Error(error.message);
  const lista = (filas ?? []) as Array<{
    id: string;
    fecha: string;
    descripcion: string | null;
    valor: number;
    estado: string;
    propuesta: unknown;
    siigo_id: string | null;
  }>;
  const etiqueta = data.grupo.slice("bancario|".length);
  if (!lista.length) throw new Error(`No hay gastos bancarios de ${etiqueta} en ${data.periodo}.`);
  // Movimientos que llegaron después de enviar el RP del mes (otro Excel, otro corte) van en un RP complementario:
  // los ya enviados no se reenvían y solo se envían los que no tienen RP.
  const yaEnSiigo = lista.filter((f) => f.siigo_id);
  const porEnviar = lista.filter((f) => !f.siigo_id);
  if (!porEnviar.length)
    return {
      ok: true,
      siigoNombre: null,
      message: `Los gastos bancarios de ${etiqueta} de ${data.periodo} ya están en Siigo; no se reenvían.`,
    };
  const pendientes = porEnviar.filter((f) => !["listo", "aprobado"].includes(f.estado));
  if (pendientes.length)
    throw new Error(
      `Faltan ${pendientes.length} gastos bancarios de ${etiqueta} por revisar (cuenta o tercero) antes de enviar el RP del mes.`,
    );

  const { payloadReciboAgrupado, referenciaGrupo } = await import("./egresos");
  const [anio, mes] = data.periodo.split("-").map(Number) as [number, number];
  const finMes = new Date(Date.UTC(anio, mes, 0)).toISOString().slice(0, 10);
  const hoy = new Date(Date.now() - 5 * 3600 * 1000).toISOString().slice(0, 10);
  const fecha = finMes < hoy ? finMes : hoy;
  const { siigoGet, siigoPostConImpuestos, siigoUseCompany } = await import("./siigo.server");
  const { aprenderImpuestoCuenta } = await import("./egresos.server");
  await siigoUseCompany(data.companyId);
  const documentId = await tipoReciboPago();
  const { payload, total, errores } = payloadReciboAgrupado(
    porEnviar.map((f) => ({
      fecha: String(f.fecha).slice(0, 10),
      descripcion: f.descripcion,
      valor: Number(f.valor),
      propuesta: f.propuesta as Propuesta,
    })),
    documentId,
    fecha,
    etiqueta,
    (
      await (
        await import("./egresos.server")
      ).impuestosParaCuentas(
        db,
        data.companyId,
        porEnviar.flatMap((f) =>
          (f.propuesta as Propuesta).cuentas
            .map((c) => c.code)
            .filter((c) => /^(1355|2365|2367|2368|2408)/.test(c)),
        ),
      )
    ).mapa,
    referenciaGrupo(porEnviar.map((f) => f.id)),
  );
  if (errores.length) throw new Error(errores.join(" "));

  // Bloqueo contra doble envío: todos los movimientos del grupo a la vez.
  const ids = porEnviar.map((f) => f.id);
  const { data: bloqueados } = await db
    .from("egresos")
    .update({ estado: "enviando", siigo_error: null, siigo_payload: payload as never })
    .in("id", ids)
    .in("estado", ["listo", "aprobado"])
    .is("siigo_id", null)
    .select("id");
  if ((bloqueados ?? []).length !== ids.length) {
    await db
      .from("egresos")
      .update({ estado: "aprobado" })
      .in(
        "id",
        (bloqueados ?? []).map((b) => b.id),
      )
      .eq("estado", "enviando")
      .is("siigo_id", null);
    throw new Error("Otro envío está en curso para estos gastos bancarios.");
  }
  try {
    const res = await siigoPostConImpuestos<{ id?: string; name?: string }>(
      "/v1/payment-receipts",
      payload,
      (cuenta, taxId) => aprenderImpuestoCuenta(db, data.companyId, cuenta, taxId),
    );
    if (!res?.id) throw new Error("Siigo no devolvió el identificador del recibo.");
    let nombre = res.name ?? null;
    try {
      nombre =
        (await siigoGet<{ name?: string }>(`/v1/payment-receipts/${encodeURIComponent(res.id)}`))
          ?.name ?? nombre;
    } catch {
      /* lectura de verificación opcional */
    }
    await db
      .from("egresos")
      .update({
        estado: "enviado",
        siigo_id: String(res.id),
        siigo_nombre: nombre,
        enviado_at: new Date().toISOString(),
      })
      .in("id", ids);
    return {
      ok: true,
      siigoNombre: nombre,
      message: `RP ${nombre ?? res.id}: ${porEnviar.length} gastos bancarios de ${etiqueta} por ${total.toLocaleString("es-CO")}${yaEnSiigo.length ? ` (complemento: los otros ${yaEnSiigo.length} ya estaban en Siigo)` : ""}.`,
    };
  } catch (e) {
    const msg = e instanceof Error ? e.message : String(e);
    // 409 «duplicated_document»: Siigo dice que ya existe un recibo igual; puede ser
    // este mismo pago creado en un intento anterior, así que se verifica antes de reintentar.
    const incierto =
      /\b409\b|duplicated_document/.test(msg) || !/\b(400|401|403|404|422)\b/.test(msg);
    await db
      .from("egresos")
      .update({
        estado: "error",
        siigo_error:
          (incierto
            ? "Respuesta de Siigo incierta: verifica en Siigo si el recibo se creó antes de reintentar. "
            : "") + msg.slice(0, 1800),
      })
      .in("id", ids)
      .is("siigo_id", null);
    return { ok: false, siigoNombre: null, message: msg };
  }
}

/** Cuentas del ajuste al peso de los recibos y CxP cruzada de la empresa (detectadas o elegidas). */
export const egresosCuentasAjuste = createServerFn({ method: "POST" })
  .middleware([requireSupabaseAuth])
  .inputValidator((input: { companyId: string }) => {
    if (!input?.companyId) throw new Error("companyId requerido");
    return input;
  })
  .handler(async ({ data, context }) => {
    const { cargarAjustes } = await import("./egresos.server");
    return cargarAjustes(context.supabase, data.companyId);
  });

/** Guarda las cuentas del ajuste al peso y la CxP cruzada, y vuelve a proponer el mes. */
export const egresosGuardarCuentasAjuste = createServerFn({ method: "POST" })
  .middleware([requireSupabaseAuth])
  .inputValidator(
    (input: {
      companyId: string;
      debito: string | null;
      credito: string | null;
      cxp: string | null;
      anticipo?: string | null;
      /** Tope del ajuste al peso automático, en pesos. */
      tope?: number | null;
      periodo?: string | null;
    }) => {
      if (!input?.companyId) throw new Error("companyId requerido");
      if (input.tope != null && !(Number(input.tope) >= 0 && Number(input.tope) <= 10000000))
        throw new Error("El tope del ajuste al peso debe estar entre 0 y 10.000.000.");
      return input;
    },
  )
  .handler(async ({ data, context }) => {
    const db = context.supabase;
    const filas = (
      [
        ["cuenta:ajuste_debito", data.debito],
        ["cuenta:ajuste_credito", data.credito],
        ["cuenta:cxp", data.cxp],
        ["cuenta:anticipo", data.anticipo ?? null],
        // El tope se guarda en pesos enteros (mismo campo de las reglas de cuentas).
        ["cuenta:tope", data.tope != null ? String(Math.round(Number(data.tope))) : null],
      ] as const
    ).map(([patron, cuenta]) => ({
      company_id: data.companyId,
      clase: "concepto",
      patron,
      tipo: "cuenta",
      cuenta_debito: String(cuenta ?? "").replace(/\D/g, "") || null,
    }));
    const { error } = await db
      .from("egreso_reglas")
      .upsert(filas, { onConflict: "company_id,clase,patron" });
    if (error) throw new Error(error.message);
    if (data.periodo) {
      const { proponerPeriodo } = await import("./egresos.server");
      return proponerPeriodo(db, data.companyId, data.periodo);
    }
    return null;
  });

/**
 * Replica el tratamiento de un egreso revisado en otros pagos del mes elegidos por la
 * usuaria: mismo tipo, tercero y cuentas. En pago de facturas, cada pago se aplica a las
 * facturas con saldo del mismo tercero (la del pago de origen primero, luego de la más
 * antigua a la más nueva) por su propio valor. Lo que no cuadre queda por revisar.
 */
export const egresosReplicar = createServerFn({ method: "POST" })
  .middleware([requireSupabaseAuth])
  .inputValidator((input: { origenId: string; destinoIds: string[] }) => {
    if (!input?.origenId || !input.destinoIds?.length)
      throw new Error("Elige los pagos a los que se replica.");
    return input;
  })
  .handler(
    async ({
      data,
      context,
    }): Promise<{ aprobados: number; porRevisar: number; mensajes: string[] }> => {
      const db = context.supabase;
      const { data: origen, error } = await db
        .from("egresos")
        .select("*")
        .eq("id", data.origenId)
        .single();
      if (error || !origen) throw new Error(error?.message ?? "Pago de origen no encontrado.");
      const po = origen.propuesta as unknown as Propuesta;
      if (!po?.tipo || po.tipo === "por_definir")
        throw new Error("Primero guarda el tratamiento del pago de origen.");
      const { data: destinos } = await db
        .from("egresos")
        .select("*")
        .in("id", data.destinoIds)
        .eq("company_id", origen.company_id)
        .is("siigo_id", null)
        .order("fecha");
      const { data: reglasBanco } = await db
        .from("egreso_reglas")
        .select("patron, cuenta_banco, payment_type_id")
        .eq("company_id", origen.company_id)
        .eq("clase", "banco");
      const banco = (etiqueta: string | null) =>
        (
          (reglasBanco ?? []) as Array<{
            patron: string;
            cuenta_banco: string | null;
            payment_type_id: string | null;
          }>
        ).find(
          (r) =>
            r.patron ===
            String(etiqueta ?? "")
              .toUpperCase()
              .trim(),
        );
      const {
        asignarPorRelacion,
        diferenciaDelPago,
        conceptoDe,
        esSinFactura,
        grupoBancario,
        proponerEgreso,
        erroresAntesDeEnviar: errores,
      } = await import("./egresos");
      const { cargarAjustes, cargarContexto, movimientoDeFila } = await import("./egresos.server");
      let contextoPropuestas: Awaited<ReturnType<typeof cargarContexto>> | null = null;
      const ajustes =
        po.tipo === "pago_facturas" ? await cargarAjustes(db, origen.company_id) : null;

      // Facturas abiertas del tercero (saldo disponible, descontando lo ya aplicado por el origen).
      type Venc = {
        prefix: string;
        consecutive: number;
        quote: number;
        due_date: string | null;
        balance: number;
        factura_proveedor: string | null;
      };
      let abiertas: Array<Venc & { disponible: number }> = [];
      if (po.tipo === "pago_facturas" && po.terceroNit) {
        const { data: cxp } = await db
          .from("siigo_cuentas_por_pagar")
          .select("prefix, consecutive, quote, due_date, balance, factura_proveedor")
          .eq("company_id", origen.company_id)
          .eq("provider_nit", po.terceroNit)
          .gt("balance", 0);
        const clave = (x: { prefix: string; consecutive: number; quote: number }) =>
          `${x.prefix}|${x.consecutive}|${x.quote}`;
        const usadas = new Map(po.items.map((i) => [clave(i), Number(i.valor)]));
        const primero = new Set(po.items.map(clave));
        abiertas = ((cxp ?? []) as Venc[])
          .map((c) => ({
            ...c,
            balance: Number(c.balance),
            disponible: Math.round((Number(c.balance) - (usadas.get(clave(c)) ?? 0)) * 100) / 100,
          }))
          .filter((c) => c.disponible > 0.009)
          .sort(
            (a, b) =>
              Number(primero.has(clave(b))) - Number(primero.has(clave(a))) ||
              String(a.due_date ?? "").localeCompare(String(b.due_date ?? "")),
          );
      }

      const filas: Array<Record<string, unknown>> = [];
      const mensajes: string[] = [];
      let aprobados = 0;
      let porRevisar = 0;
      for (const d of (destinos ?? []) as Array<
        Record<string, unknown> & {
          id: string;
          valor: number;
          fecha: string;
          cuenta_etiqueta: string | null;
          descripcion: string | null;
          relacion: string | null;
          observaciones: string | null;
          estado: string;
          tercero_nit: string | null;
          tercero_nombre: string | null;
        }
      >) {
        if (["enviando", "enviado"].includes(d.estado)) continue;
        // Un pago marcado N/F (sin factura) no se aplica a facturas: vuelve a su propuesta normal.
        if (po.tipo === "pago_facturas" && esSinFactura(d.relacion)) {
          contextoPropuestas ??= await cargarContexto(db, origen.company_id);
          const np = proponerEgreso(
            { ...movimientoDeFila(d as never), terceroNit: null },
            contextoPropuestas,
          );
          const est = np.tipo === "omitir" && np.listo ? "omitido" : np.listo ? "listo" : "por_revisar";
          if (est === "por_revisar") porRevisar += 1;
          else aprobados += 1;
          mensajes.push(
            `${String(d.fecha).slice(0, 10)} ${d.descripcion ?? ""}: es un pago N/F (sin factura); no se aplicó a facturas.`,
          );
          filas.push({
            ...d,
            tipo: np.tipo,
            propuesta: np,
            estado: est,
            motivos: np.motivos,
            tercero_nit: np.terceroNit,
            editado_por_usuaria: false,
          });
          continue;
        }
        // El pago de facturas y el anticipo son de un tercero: nunca se pasan a un pago que
        // es de otro proveedor (su NIT o su nombre en el reporte es distinto).
        const nitDestino = nitSinDv(String(d.tercero_nit ?? ""));
        const nombreDestino = String(d.tercero_nombre ?? "")
          .normalize("NFD")
          .replace(/[\u0300-\u036f]/g, "")
          .toUpperCase()
          .replace(/[^A-Z0-9]+/g, " ")
          .trim();
        const nombreOrigen = String(po.terceroNombre ?? origen.tercero_nombre ?? "")
          .normalize("NFD")
          .replace(/[\u0300-\u036f]/g, "")
          .toUpperCase()
          .replace(/[^A-Z0-9]+/g, " ")
          .trim();
        const otroTercero =
          (!!nitDestino && !!po.terceroNit && nitDestino !== nitSinDv(po.terceroNit)) ||
          (!nitDestino && !!nombreDestino && !!nombreOrigen && nombreDestino !== nombreOrigen);
        if ((po.tipo === "pago_facturas" || po.tipo === "anticipo") && otroTercero) {
          mensajes.push(
            `${String(d.fecha).slice(0, 10)} ${d.descripcion ?? ""}: no se replicó, es de otro tercero (${d.tercero_nombre ?? d.tercero_nit}).`,
          );
          continue;
        }
        const valor = Number(d.valor);
        const b = banco(d.cuenta_etiqueta);
        const p: Propuesta = {
          ...po,
          items: [],
          cuentas: [],
          paymentTypeId: b?.payment_type_id ?? null,
          cuentaBanco: b?.cuenta_banco ?? null,
          ajuste: null,
          anticipo: null,
          lineas: null,
          cuentaCxp: null,
          grupo: null,
          listo: false,
          motivos: [],
          notas: [
            `Tratamiento replicado de ${String(origen.fecha).slice(0, 10)} ${origen.descripcion ?? ""}.`,
          ],
        };
        // En un recibo detallado (cuentas) se replican las cuentas, no el tercero: cada pago
        // conserva el suyo cuando lo tiene.
        if (po.tipo === "detallado" && nitDestino) {
          p.terceroNit = nitDestino;
          p.terceroNombre = d.tercero_nombre ?? p.terceroNombre;
        }
        if (po.tipo === "detallado") {
          const debito = po.cuentas.find((c) => c.movimiento === "Debit")?.code;
          if (debito && p.cuentaBanco) {
            const desc = String(d.descripcion ?? "Egreso").slice(0, 100);
            p.cuentas = [
              { code: debito, movimiento: "Debit", valor, descripcion: desc },
              { code: p.cuentaBanco, movimiento: "Credit", valor, descripcion: desc },
            ];
          }
          p.grupo = grupoBancario(
            conceptoDe({ relacion: d.relacion, descripcion: d.descripcion, aplicacion: null })
              ?.id ?? null,
            d.cuenta_etiqueta,
          );
        }
        let faltantes: string[] = [];
        if (po.tipo === "pago_facturas") {
          // Si la relación cita facturas («FE 367»), cada documento va a SU factura; solo sin facturas citadas
          // se aplica por antigüedad.
          const porRelacion = asignarPorRelacion(d.relacion, d.observaciones, valor, abiertas);
          let restante =
            Math.round((valor - (porRelacion?.items.reduce((t, x) => t + x.valor, 0) ?? 0)) * 100) / 100;
          if (porRelacion) {
            p.items.push(...porRelacion.items);
            faltantes = porRelacion.faltantes;
          }
          for (const c of porRelacion ? [] : abiertas) {
            if (restante <= 0.009) break;
            const v = Math.round(Math.min(c.disponible, restante) * 100) / 100;
            if (v <= 0) continue;
            p.items.push({
              prefix: c.prefix,
              consecutive: c.consecutive,
              quote: c.quote,
              valor: v,
              factura: c.factura_proveedor,
              saldo: c.balance,
              vence: c.due_date,
            });
            c.disponible = Math.round((c.disponible - v) * 100) / 100;
            restante = Math.round((restante - v) * 100) / 100;
          }
          abiertas = abiertas.filter((c) => c.disponible > 0.009);
          // Lo que no cubren las facturas: ajuste al peso (hasta el tope) o anticipo al proveedor.
          if (restante > 0.009 && p.items.length) {
            const dif = diferenciaDelPago(valor, valor - restante, ajustes ?? undefined);
            p.ajuste = dif.ajuste;
            p.anticipo = dif.anticipo;
            if (p.ajuste || p.anticipo) p.cuentaCxp = ajustes?.cxp ?? null;
          }
        }
        const e =
          p.tipo === "omitir" ? [] : errores({ valor, fecha: String(d.fecha).slice(0, 10) }, p);
        if (po.tipo === "pago_facturas" && e.some((x) => x.startsWith("Las facturas suman")))
          e.push("No hay más facturas con saldo de este tercero para cubrir el pago.");
        for (const f of faltantes)
          e.push(`La factura ${f} no está entre las cuentas por pagar con saldo de este tercero.`);
        const estado = p.tipo === "omitir" ? "omitido" : e.length ? "por_revisar" : "aprobado";
        if (estado === "aprobado" || estado === "omitido") aprobados += 1;
        else {
          porRevisar += 1;
          mensajes.push(`${String(d.fecha).slice(0, 10)} ${d.descripcion ?? ""}: ${e.join(" ")}`);
        }
        filas.push({
          ...d,
          tipo: p.tipo,
          propuesta: { ...p, listo: e.length === 0, motivos: e },
          estado,
          motivos: e,
          tercero_nit: p.terceroNit,
          editado_por_usuaria: true,
        });
      }
      for (let i = 0; i < filas.length; i += 300) {
        const { error: e2 } = await db
          .from("egresos")
          .upsert(filas.slice(i, i + 300) as never, { onConflict: "id" });
        if (e2) throw new Error(e2.message);
      }
      return { aprobados, porRevisar, mensajes: mensajes.slice(0, 20) };
    },
  );

// ---------------------------------------------------------------------------
// Verificar en Siigo los recibos con error antes de reintentarlos
// ---------------------------------------------------------------------------
type ReciboSiigo = { id?: string; name?: string; observations?: string | null };

/**
 * Un error 500/409 o una respuesta perdida deja el recibo «incierto»: Siigo pudo crearlo. Cada recibo se envía con
 * una marca «Ref …» en las observaciones (el individual con los 8 primeros del id del egreso; el RP único de
 * gastos bancarios con la de su grupo) y queda guardada con lo enviado; aquí se busca ESA marca en Siigo:
 *  - si existe, el egreso pasa a «enviado» con su RP (no se duplica);
 *  - si no existe y se leyeron todos los recibos desde que existe el egreso, vuelve a «aprobado»;
 *  - si se envió sin marca y la respuesta fue incierta, o el listado quedó incompleto, NO se cambia
 *    (no se puede comprobar: devolverlo a «Aprobados» podría duplicar el recibo).
 */
export const egresosVerificarErrores = createServerFn({ method: "POST" })
  .middleware([requireSupabaseAuth])
  .inputValidator((input: { companyId: string; periodo: string }) => {
    if (!input?.companyId || !/^\d{4}-\d{2}$/.test(input.periodo ?? ""))
      throw new Error("Empresa y mes requeridos.");
    return input;
  })
  .handler(
    async ({
      data,
      context,
    }): Promise<{
      enSiigo: number;
      paraReintentar: number;
      sinVerificar: number;
      parciales: number;
      message: string;
    }> => {
      const db = context.supabase as unknown as SupabaseClient;
      const { data: filas, error } = await db
        .from("egresos")
        .select("id, siigo_payload, siigo_error, created_at")
        .eq("company_id", data.companyId)
        .eq("period", data.periodo)
        .eq("estado", "error")
        .is("siigo_id", null);
      if (error) throw new Error(error.message);
      const lista = (filas ?? []) as Array<{
        id: string;
        siigo_payload: unknown;
        siigo_error: string | null;
        created_at: string | null;
      }>;
      if (!lista.length)
        return { enSiigo: 0, paraReintentar: 0, sinVerificar: 0, parciales: 0, message: "No hay recibos con error." };

      const { marcasDeReferencia } = await import("./egresos");
      const { siigoGet, siigoUseCompany } = await import("./siigo.server");
      await siigoUseCompany(data.companyId);
      // Recibos creados desde que existe el egreso con error más antiguo (un recibo no pudo crearse antes),
      // y como mínimo los últimos 15 días.
      const masAntiguo = Math.min(
        Date.now() - 15 * 86400000,
        ...lista.map((f) => {
          const t = Date.parse(String(f.created_at ?? ""));
          return Number.isFinite(t) ? t - 86400000 : Number.POSITIVE_INFINITY;
        }),
      );
      const desde = new Date(masAntiguo).toISOString().slice(0, 10);
      const recibos: ReciboSiigo[] = [];
      let listadoCompleto = false;
      for (let page = 1; page <= 40; page++) {
        const r = await siigoGet<{ results?: ReciboSiigo[] } | ReciboSiigo[]>(
          `/v1/payment-receipts?created_start=${desde}&page=${page}&page_size=100`,
        );
        const l = Array.isArray(r) ? r : (r.results ?? []);
        recibos.push(...l);
        if (l.length < 100) {
          listadoCompleto = true;
          break;
        }
      }
      const traeObservaciones = recibos.some((r) => typeof r.observations === "string");
      if (!traeObservaciones)
        return {
          enSiigo: 0,
          paraReintentar: 0,
          sinVerificar: lista.length,
          parciales: 0,
          message: `Siigo no entrega las observaciones en el listado (${recibos.length} recibos leídos): no se puede verificar solo. No se cambió nada; revisa en Siigo antes de reintentar.`,
        };

      let enSiigo = 0;
      let paraReintentar = 0;
      let parciales = 0;
      let sinVerificar = 0;
      for (const f of lista) {
        const creados = ((f.siigo_payload ?? {}) as { creados?: unknown[] }).creados ?? [];
        if (creados.length) {
          parciales += 1; // ya tiene una parte creada: se maneja con «Reintentar» (solo crea lo que falta)
          continue;
        }
        const marcas = marcasDeReferencia(f.siigo_payload);
        const hallados = marcas.length
          ? recibos.filter((r) => {
              const obs = String(r.observations ?? "");
              return r.id && marcas.some((m) => obs.includes(m));
            })
          : [];
        if (hallados.length) {
          await db
            .from("egresos")
            .update({
              estado: "enviado",
              siigo_id: String(hallados[0]!.id),
              siigo_nombre: hallados.map((h) => h.name ?? h.id).join(" + "),
              enviado_at: new Date().toISOString(),
              siigo_error: null,
            })
            .eq("id", f.id)
            .eq("estado", "error")
            .is("siigo_id", null);
          enSiigo += 1;
          continue;
        }
        // Sin marca solo se puede reenviar con seguridad lo que Siigo rechazó con certeza.
        const incierto = /^Respuesta de Siigo incierta/.test(String(f.siigo_error ?? ""));
        const comprobado = marcas.length ? listadoCompleto : !incierto;
        if (!comprobado) {
          sinVerificar += 1;
          continue;
        }
        await db
          .from("egresos")
          .update({ estado: "aprobado", siigo_error: null })
          .eq("id", f.id)
          .eq("estado", "error")
          .is("siigo_id", null);
        paraReintentar += 1;
      }
      return {
        enSiigo,
        paraReintentar,
        sinVerificar,
        parciales,
        message: `${enSiigo} ya estaban creados en Siigo (quedaron como enviados); ${paraReintentar} no existían y volvieron a «Aprobados» para reenviarlos${parciales ? `; ${parciales} tienen una parte creada y se reintentan uno a uno con «Reintentar»` : ""}${sinVerificar ? `; ${sinVerificar} NO se pudieron comprobar (se enviaron sin referencia, p. ej. un RP de gastos bancarios anterior, o Siigo no entregó el listado completo) y siguen en «Con error»: búscalos en Siigo antes de reintentar` : ""}.`,
      };
    },
  );

// ---------------------------------------------------------------------------
// Probar variantes de UN recibo con error (para hallar qué dato rechaza Siigo con un 500)
// ---------------------------------------------------------------------------
export type IntentoVariante = {
  clave: string;
  etiqueta: string;
  resultado: "aceptada" | "rechazada" | "detenida";
  detalle: string;
};

/**
 * Toma el recibo exacto que ya se había enviado (siigo_payload) y lo prueba por variantes, en orden,
 * cambiando una sola cosa a la vez (ver egresos-variantes.ts). Se detiene en la primera que Siigo
 * acepte: esa pasa a ser el recibo real del pago (queda «enviado»), así que no se duplica nada.
 * Entre un intento y otro revisa que Siigo no haya creado el recibo a pesar del 500; si aparece un
 * recibo nuevo se detiene y no sigue enviando. Solo funciona sobre UN egreso, nunca en bloque.
 */
export async function egresosProbarVariantesCore(
  db: SupabaseClient,
  egresoId: string,
): Promise<{ ok: boolean; message: string; intentos: IntentoVariante[] }> {
  const { data: f, error } = await db
    .from("egresos")
    .select("id, company_id, estado, siigo_id, siigo_payload, propuesta")
    .eq("id", egresoId)
    .single();
  if (error || !f) throw new Error(error?.message ?? "Egreso no encontrado.");
  if (f.siigo_id) throw new Error("Este egreso ya está en Siigo.");
  if (f.estado !== "error") throw new Error("Solo se prueban recibos que están «Con error».");
  const p = f.propuesta as unknown as Propuesta;
  if ((p as { grupo?: string | null }).grupo)
    throw new Error("Los gastos bancarios agrupados no se prueban por variantes.");
  type Parte = { parte: "pago" | "anticipo"; payload: Record<string, unknown> };
  type Creado = { parte: string; id: string; nombre: string | null };
  const guardado = (f.siigo_payload ?? {}) as { partes?: Parte[]; creados?: Creado[] };
  const partes = guardado.partes ?? [];
  const creados = [...(guardado.creados ?? [])];
  const pendientes = partes.filter((x) => !creados.some((c) => c.parte === x.parte));
  if (!pendientes.length)
    throw new Error("No hay un recibo enviado que probar: usa «Reintentar» o «Revisar».");

  const { siigoGet, siigoUseCompany } = await import("./siigo.server");
  const { siigoPostConImpuestos } = await import("./siigo.server");
  const { aprenderImpuestoCuenta } = await import("./egresos.server");
  const { variantesDe } = await import("./egresos-variantes");
  const { marcasDeReferencia } = await import("./egresos");
  await siigoUseCompany(f.company_id);

  // Recibos que Siigo tiene desde ayer: sirven para detectar un recibo creado a pesar del 500.
  type ReciboLista = { id?: string; name?: string; observations?: string | null };
  const leerRecientes = async (): Promise<Map<string, ReciboLista>> => {
    const desde = new Date(Date.now() - 2 * 86400000).toISOString().slice(0, 10);
    const mapa = new Map<string, ReciboLista>();
    for (let page = 1; page <= 30; page++) {
      const r = await siigoGet<{ results?: ReciboLista[] } | ReciboLista[]>(
        `/v1/payment-receipts?created_start=${desde}&page=${page}&page_size=100`,
      );
      const l = Array.isArray(r) ? r : (r.results ?? []);
      for (const x of l) if (x.id) mapa.set(String(x.id), x);
      if (l.length < 100) return mapa;
    }
    throw new Error("Siigo devolvió demasiados recibos recientes para comprobarlos.");
  };
  let antes: Map<string, ReciboLista>;
  try {
    antes = await leerRecientes();
  } catch (e) {
    throw new Error(
      `No se pudo leer Siigo para comprobar que no haya duplicados, así que no se envió nada: ${e instanceof Error ? e.message : String(e)}`,
    );
  }
  const marcas = marcasDeReferencia(f.siigo_payload);
  const yaCreado = [...antes.values()].filter((r) =>
    marcas.some((m) => String(r.observations ?? "").includes(m)),
  );
  if (yaCreado.length) {
    await db
      .from("egresos")
      .update({
        estado: "enviado",
        siigo_id: String(yaCreado[0]!.id),
        siigo_nombre: yaCreado.map((h) => h.name ?? h.id).join(" + "),
        enviado_at: new Date().toISOString(),
        siigo_error: null,
      })
      .eq("id", f.id)
      .eq("estado", "error")
      .is("siigo_id", null);
    return {
      ok: true,
      message: `Siigo ya tenía este recibo (${yaCreado[0]!.name ?? yaCreado[0]!.id}): quedó como enviado.`,
      intentos: [],
    };
  }

  // Bloqueo contra doble envío mientras se prueba.
  const { data: bloqueado } = await db
    .from("egresos")
    .update({ estado: "enviando", siigo_error: null })
    .eq("id", f.id)
    .eq("estado", "error")
    .is("siigo_id", null)
    .select("id");
  if (!bloqueado?.length) throw new Error("Este egreso ya se está enviando a Siigo.");

  const intentos: IntentoVariante[] = [];
  let varianteUsada = null as string | null;
  let detenido = null as string | null;
  try {
    for (const parte of pendientes) {
      let creada = false;
      const todas: ReturnType<typeof variantesDe> = variantesDe(parte.payload, {
        paymentTypeId: p.paymentTypeId,
        cuentaBanco: p.cuentaBanco,
      });
      // Si una variante ya sirvió para la parte anterior, se prueba primero.
      const orden: ReturnType<typeof variantesDe> = varianteUsada
        ? [...todas.filter((v) => v.clave === varianteUsada), ...todas.filter((v) => v.clave !== varianteUsada)]
        : todas;
      for (const v of orden) {
        try {
          const res = await siigoPostConImpuestos<{ id?: string; name?: string }>(
            "/v1/payment-receipts",
            v.payload,
            (cuenta, taxId) => aprenderImpuestoCuenta(db, f.company_id, cuenta, taxId),
          );
          if (!res?.id) throw new Error("Siigo no devolvió el identificador del recibo.");
          let nombre = res.name ?? null;
          try {
            const leido = await siigoGet<{ name?: string }>(
              `/v1/payment-receipts/${encodeURIComponent(res.id)}`,
            );
            nombre = leido?.name ?? nombre;
          } catch {
            /* la lectura de verificación es opcional */
          }
          creados.push({ parte: parte.parte, id: String(res.id), nombre });
          await db
            .from("egresos")
            .update({ siigo_payload: { partes, creados, variante: v.etiqueta } as never })
            .eq("id", f.id);
          intentos.push({
            clave: v.clave,
            etiqueta: v.etiqueta,
            resultado: "aceptada",
            detalle: `Siigo creó ${nombre ?? res.id}.`,
          });
          varianteUsada = v.clave;
          creada = true;
          break;
        } catch (e) {
          const msg = (e instanceof Error ? e.message : String(e)).slice(0, 300);
          intentos.push({ clave: v.clave, etiqueta: v.etiqueta, resultado: "rechazada", detalle: msg });
          // ¿Siigo creó el recibo a pesar del error? Si aparece uno nuevo, no se sigue enviando.
          let despues: Map<string, ReciboLista> | null = null;
          try {
            despues = await leerRecientes();
          } catch {
            detenido =
              "No se pudo comprobar en Siigo si el intento anterior creó el recibo; se detuvo para no duplicar.";
          }
          if (despues) {
            const nuevos = [...despues.values()].filter((r) => r.id && !antes.has(String(r.id)));
            if (nuevos.length) {
              const propio = nuevos.filter((r) =>
                marcas.some((m) => String(r.observations ?? "").includes(m)),
              );
              const nombresNuevos = nuevos.map((r) => r.name ?? r.id).join(", ");
              if (propio.length === 1 && nuevos.length === 1) {
                creados.push({ parte: parte.parte, id: String(propio[0]!.id), nombre: propio[0]!.name ?? null });
                intentos[intentos.length - 1] = {
                  clave: v.clave,
                  etiqueta: v.etiqueta,
                  resultado: "aceptada",
                  detalle: `Siigo respondió error pero SÍ creó ${propio[0]!.name ?? propio[0]!.id}.`,
                };
                creada = true;
                break;
              }
              detenido = `Apareció en Siigo un recibo nuevo (${nombresNuevos}) después de un intento con error. Se detuvo: revisa en Siigo si es este pago antes de seguir.`;
            }
          }
          if (detenido) break;
        }
      }
      if (!creada) break;
    }
    const completo = pendientes.every((x) => creados.some((c) => c.parte === x.parte));
    if (completo) {
      const nombres = creados.map((c) => c.nombre ?? c.id).join(" + ");
      await db
        .from("egresos")
        .update({
          estado: "enviado",
          siigo_id: creados[0]!.id,
          siigo_nombre: nombres,
          enviado_at: new Date().toISOString(),
          siigo_error: null,
          siigo_payload: { partes, creados, variante: intentos.find((i) => i.resultado === "aceptada")?.etiqueta ?? null } as never,
        })
        .eq("id", f.id);
      await descontarSaldoLocalCxp(db, f.company_id, p);
      const ganadora = intentos.filter((i) => i.resultado === "aceptada").pop()!;
      return {
        ok: true,
        message: `Siigo aceptó el recibo ${nombres} con la variante «${ganadora.etiqueta}».`,
        intentos,
      };
    }
  } catch (e) {
    detenido = e instanceof Error ? e.message : String(e);
  }
  const rechazos = intentos.filter((i) => i.resultado === "rechazada").length;
  const parcial = creados.length
    ? `Ya se creó en Siigo ${creados.map((c) => c.nombre ?? c.id).join(", ")}; solo falta el resto. `
    : "";
  const mensaje =
    detenido ??
    `Siigo rechazó las ${rechazos} variantes probadas: el problema no está en las observaciones, las descripciones, la sucursal ni el vencimiento.`;
  await db
    .from("egresos")
    .update({
      estado: "error",
      siigo_payload: { partes, creados } as never,
      siigo_error: (parcial + mensaje).slice(0, 1600),
    })
    .eq("id", f.id)
    .is("siigo_id", null);
  return { ok: false, message: mensaje, intentos };
}

export const egresosProbarVariantes = createServerFn({ method: "POST" })
  .middleware([requireSupabaseAuth])
  .inputValidator((input: { egresoId: string }) => {
    if (!input?.egresoId) throw new Error("egresoId requerido");
    return input;
  })
  .handler(({ data, context }) =>
    egresosProbarVariantesCore(context.supabase as unknown as SupabaseClient, data.egresoId),
  );

// ---------------------------------------------------------------------------
// Leer de Siigo un recibo de pago ya creado (solo lectura), p. ej. uno hecho a mano
// ---------------------------------------------------------------------------
/**
 * Devuelve tal cual el JSON que Siigo guarda de un recibo de pago (por su nombre, p. ej. «RP-4-3966»).
 * Sirve para comparar un recibo hecho a mano, que Siigo sí acepta, con el que envía la herramienta y
 * así encontrar qué le molesta a Siigo. Solo lee: no crea ni modifica nada.
 */
export const egresosLeerReciboSiigo = createServerFn({ method: "POST" })
  .middleware([requireSupabaseAuth])
  .inputValidator((input: { companyId: string; nombre: string }) => {
    const nombre = String(input?.nombre ?? "").trim();
    if (!input?.companyId) throw new Error("Empresa requerida.");
    if (!/^[A-Za-z]{1,6}-\d{1,3}-\d{1,9}$/.test(nombre))
      throw new Error("Escribe el nombre del recibo tal como aparece en Siigo, por ejemplo RP-4-3966.");
    return { companyId: input.companyId, nombre };
  })
  .handler(async ({ data, context }): Promise<{ id: string; nombre: string; json: string }> => {
    const db = context.supabase as unknown as SupabaseClient;
    // Verifica que la persona tenga acceso a la empresa (la lectura de egresos respeta sus permisos).
    const { data: acceso, error } = await db
      .from("egresos")
      .select("id")
      .eq("company_id", data.companyId)
      .limit(1);
    if (error) throw new Error(error.message);
    if (!acceso?.length) throw new Error("No tienes acceso a esa empresa o aún no tiene egresos.");

    const { siigoGet, siigoUseCompany } = await import("./siigo.server");
    await siigoUseCompany(data.companyId);
    type Rec = { id?: string; name?: string };
    const lista = (r: { results?: Rec[] } | Rec[]) => (Array.isArray(r) ? r : (r.results ?? []));
    let hallado: Rec | undefined;
    try {
      hallado = lista(
        await siigoGet<{ results?: Rec[] } | Rec[]>(
          `/v1/payment-receipts?name=${encodeURIComponent(data.nombre)}`,
        ),
      ).find((r) => r.name === data.nombre);
    } catch {
      /* si Siigo no admite el filtro por nombre se busca en el listado */
    }
    if (!hallado) {
      const desde = new Date(Date.now() - 90 * 86400000).toISOString().slice(0, 10);
      for (let page = 1; page <= 40 && !hallado; page++) {
        const l = lista(
          await siigoGet<{ results?: Rec[] } | Rec[]>(
            `/v1/payment-receipts?created_start=${desde}&page=${page}&page_size=100`,
          ),
        );
        hallado = l.find((r) => r.name === data.nombre);
        if (l.length < 100) break;
      }
    }
    if (!hallado?.id)
      throw new Error(`Siigo no devolvió un recibo llamado ${data.nombre} entre los creados en los últimos 90 días.`);
    const completo = await siigoGet<Record<string, unknown>>(
      `/v1/payment-receipts/${encodeURIComponent(String(hallado.id))}`,
    );
    return { id: String(hallado.id), nombre: data.nombre, json: JSON.stringify(completo, null, 2) };
  });

// ---------------------------------------------------------------------------
// Diagnóstico de solo lectura de los recibos con error (no envía nada a Siigo)
// ---------------------------------------------------------------------------
export type HallazgoDiagnostico = {
  egresoId: string;
  pago: string;
  valor: number;
  hallazgos: string[];
};

/**
 * Para cada recibo con error compara lo que se envió con lo que Siigo tiene HOY, solo leyendo:
 *  - el tercero (¿existe por ese documento? ¿activo? ¿sucursal 0?),
 *  - cada factura del recibo en las cuentas por pagar de Siigo (¿existe? ¿saldo y fecha de vencimiento iguales?).
 * Sirve para encontrar por qué Siigo responde 500 sin volver a enviar ni arriesgar duplicados.
 */
export const egresosDiagnosticarErrores = createServerFn({ method: "POST" })
  .middleware([requireSupabaseAuth])
  .inputValidator((input: { companyId: string; periodo: string }) => {
    if (!input?.companyId || !/^\d{4}-\d{2}$/.test(input.periodo ?? ""))
      throw new Error("Empresa y mes requeridos.");
    return input;
  })
  .handler(async ({ data, context }) => {
    const db = context.supabase as unknown as SupabaseClient;
    const { data: filas, error } = await db
      .from("egresos")
      .select("id, descripcion, valor, propuesta, siigo_payload")
      .eq("company_id", data.companyId)
      .eq("period", data.periodo)
      .eq("estado", "error")
      .is("siigo_id", null)
      .limit(200);
    if (error) throw new Error(error.message);
    const lista = (filas ?? []) as Array<{
      id: string;
      descripcion: string | null;
      valor: number;
      propuesta: Propuesta | null;
      siigo_payload: unknown;
    }>;
    if (!lista.length) return { resultados: [] as HallazgoDiagnostico[], resumen: "No hay recibos con error." };

    const { siigoGet, siigoUseCompany } = await import("./siigo.server");
    const { siigoFindCustomer, siigoFindCustomers, normalizeNit } = await import("./siigo-customers.server");
    await siigoUseCompany(data.companyId);

    type Due = {
      due?: { prefix?: string; consecutive?: number | string; quote?: number | string; date?: string; balance?: number };
      cost_center?: { code?: string; name?: string } | null;
    };
    // Cuentas que Siigo exige con centro de costo (PUC sincronizado) y si la empresa usa centros de costo.
    const cuentasDe = (p: Propuesta | null): string[] =>
      [
        ...(p?.cuentas ?? []).map((c) => c.code),
        p?.cuentaBanco,
        p?.cuentaCxp,
        p?.ajuste?.cuenta,
      ]
        .filter((x): x is string => !!x)
        .map(String);
    const codigos = new Set<string>();
    for (const f of lista) for (const c of cuentasDe(f.propuesta)) codigos.add(c);
    const { data: pucCc } = codigos.size
      ? await db
          .from("puc_accounts")
          .select("code, requires_cost_center")
          .eq("company_id", data.companyId)
          .in("code", [...codigos])
      : { data: [] as Array<{ code: string; requires_cost_center: boolean | null }> };
    const exigenCc = new Set(
      ((pucCc ?? []) as Array<{ code: string; requires_cost_center: boolean | null }>)
        .filter((c) => c.requires_cost_center)
        .map((c) => String(c.code)),
    );
    const nits = [...new Set(lista.map((f) => normalizeNit(f.propuesta?.terceroNit)).filter(Boolean))];
    const terceros = new Map<string, Awaited<ReturnType<typeof siigoFindCustomer>>>();
    const cxpSiigo = new Map<string, Due[]>();
    const registrosTercero = new Map<string, Awaited<ReturnType<typeof siigoFindCustomers>>>();
    for (const nit of nits.slice(0, 40)) {
      try {
        registrosTercero.set(nit, await siigoFindCustomers(nit));
      } catch {
        /* sin lectura de los registros del tercero */
      }
      try {
        terceros.set(nit, await siigoFindCustomer(nit));
      } catch {
        terceros.set(nit, null);
      }
      try {
        const out: Due[] = [];
        for (let page = 1; page <= 10; page++) {
          const r = await siigoGet<{ results?: Due[] } | Due[]>(
            `/v1/accounts-payable?page=${page}&page_size=100&provider_identification=${encodeURIComponent(nit)}`,
          );
          const l = Array.isArray(r) ? r : (r.results ?? []);
          out.push(...l);
          if (l.length < 100) break;
        }
        cxpSiigo.set(nit, out);
      } catch {
        /* sin lectura de CxP de este tercero */
      }
    }

    const resultados: HallazgoDiagnostico[] = [];
    for (const f of lista) {
      const p = f.propuesta;
      const nit = normalizeNit(p?.terceroNit);
      const hallazgos: string[] = [];
      const t = nit ? terceros.get(nit) : null;
      if (!nit) hallazgos.push("El recibo no tiene tercero.");
      else if (t === null)
        hallazgos.push(`Siigo NO encuentra al tercero ${nit} por ese documento (el API no lo reconoce).`);
      else if (t) {
        if (t.active === false) hallazgos.push(`El tercero ${nit} está INACTIVO en Siigo.`);
        if (t.branch_office != null && Number(t.branch_office) !== 0)
          hallazgos.push(`El tercero ${nit} tiene sucursal ${t.branch_office}, no 0 (el recibo se envía a la sucursal 0).`);
      }
      const varios = nit ? registrosTercero.get(nit) : undefined;
      if (varios && varios.length > 1)
        hallazgos.push(
          `Siigo tiene ${varios.length} registros con el documento ${nit} (${varios
            .map((c) => `id ${String(c.id).slice(0, 8)} · sucursal ${c.branch_office ?? "?"} · ${c.type ?? "sin tipo"} · ${c.active === false ? "inactivo" : "activo"}`)
            .join("; ")}): el API de recibos solo recibe el documento y puede tomar uno distinto al que elige la pantalla.`,
        );
      for (const c of new Set(cuentasDe(p ?? null)))
        if (exigenCc.has(c))
          hallazgos.push(`La cuenta ${c} exige centro de costo en Siigo y el recibo no lo envía.`);
      const dues = cxpSiigo.get(nit);
      for (const i of p?.items ?? []) {
        if (!dues) {
          hallazgos.push(`No se pudo leer en Siigo las cuentas por pagar de ${nit}.`);
          break;
        }
        const enSiigo = dues.find(
          (d) =>
            String(d.due?.prefix ?? "").trim() === String(i.prefix).trim() &&
            Number(d.due?.consecutive) === Number(i.consecutive) &&
            (Number(d.due?.quote ?? 1) || 1) === Number(i.quote || 1),
        );
        const nombre = `${i.prefix}-${i.consecutive}`;
        const centros = [
          ...new Set(
            dues
              .filter(
                (d) =>
                  String(d.due?.prefix ?? "").trim() === String(i.prefix).trim() &&
                  Number(d.due?.consecutive) === Number(i.consecutive),
              )
              .map((d) => d.cost_center?.code)
              .filter((x): x is string => !!x),
          ),
        ];
        if (centros.length)
          hallazgos.push(
            `La factura ${nombre} tiene centro de costo ${centros.join(", ")} en Siigo y el recibo de pago no lo envía.`,
          );
        if (!enSiigo)
          hallazgos.push(`La factura ${nombre} NO está hoy en las cuentas por pagar de Siigo (¿ya se pagó o se anuló?).`);
        else {
          const saldo = Number(enSiigo.due?.balance ?? 0);
          if (Math.abs(saldo) < 0.005)
            hallazgos.push(`La factura ${nombre} tiene saldo 0 en Siigo (ya está pagada).`);
          else if (i.valor > saldo + 0.01 && i.valor > 0)
            hallazgos.push(`La factura ${nombre}: se paga ${i.valor} y su saldo en Siigo es ${saldo}.`);
          const vence = String(enSiigo.due?.date ?? "").slice(0, 10);
          if (i.vence && vence && vence !== String(i.vence).slice(0, 10))
            hallazgos.push(`La factura ${nombre}: vence ${vence} en Siigo y se envió ${String(i.vence).slice(0, 10)}.`);
        }
      }
      resultados.push({
        egresoId: f.id,
        pago: f.descripcion ?? "",
        valor: Number(f.valor),
        hallazgos: hallazgos.length ? hallazgos : ["Sin diferencias visibles: tercero y facturas coinciden con Siigo."],
      });
    }
    const conHallazgo = resultados.filter((r) => !r.hallazgos[0]!.startsWith("Sin diferencias")).length;
    const nitsDuplicados = [...registrosTercero.values()].filter((l) => l.length > 1).length;
    return {
      resultados,
      resumen: `${resultados.length} recibos revisados: ${conHallazgo} con diferencias contra Siigo, ${resultados.length - conHallazgo} sin diferencias visibles. Terceros con más de un registro en Siigo: ${nitsDuplicados} de ${registrosTercero.size} leídos.`,
    };
  });
