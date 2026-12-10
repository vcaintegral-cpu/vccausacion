import { useMemo, useState } from "react";
import { createFileRoute } from "@tanstack/react-router";
import { useQueryClient } from "@tanstack/react-query";
import { useServerFn } from "@tanstack/react-start";
import { toast } from "sonner";
import * as XLSX from "xlsx";
import { AlertTriangle, CheckCircle2, Download, FileUp, Loader2, Trash2 } from "lucide-react";

import { EmptyCompany, useCompanies } from "@/components/app-shell";
import { Button } from "@/components/ui/button";
import { supabase } from "@/integrations/supabase/client";
import { useActiveCompany } from "@/lib/active-company";
import { cop, fecha } from "@/lib/format";
import {
  conciliar,
  documentosDelToken,
  leerTokenDian,
  type DocDian,
  type Sentido,
  type Registrada,
  type ResultadoConciliacion,
  type TipoCompra,
} from "@/lib/conciliacion-dian";
import { leerPaginasSiigo, type DocSiigoResumen, type EndpointSiigo } from "@/lib/conciliacion-dian.functions";

export const Route = createFileRoute("/_authenticated/conciliacion-dian")({
  head: () => ({
    meta: [
      { title: "Conciliación DIAN · Compras del mes" },
      { name: "description", content: "Cruza el token de la DIAN con las compras registradas en Siigo y en la herramienta." },
      { property: "og:title", content: "Conciliación DIAN" },
      { property: "og:type", content: "website" },
      { name: "twitter:card", content: "summary" },
    ],
  }),
  component: ConciliacionDian,
});

type CompraDian = DocDian & { clase: TipoCompra };
const CLASE: Record<TipoCompra, string> = { factura: "Factura", nota_credito: "Nota crédito", nota_debito: "Nota débito", documento_equivalente: "Doc. equivalente" };

function ConciliacionDian() {
  const companyId = useActiveCompany();
  const { data: companies } = useCompanies();
  const queryClient = useQueryClient();
  const siigoPaginas = useServerFn(leerPaginasSiigo);
  const [sentido, setSentido] = useState<Sentido>("compras");
  const [docsToken, setDocsToken] = useState<DocDian[]>([]);
  const [progreso, setProgreso] = useState<string>("");
  const [archivo, setArchivo] = useState<string | null>(null);
  const [resumenToken, setResumenToken] = useState<string>("");
  const [trabajando, setTrabajando] = useState(false);
  const [resultado, setResultado] = useState<ResultadoConciliacion | null>(null);
  const [aviso, setAviso] = useState<string | null>(null);
  const [borrando, setBorrando] = useState(false);

  const nitEmpresa = companies?.find((c) => c.id === companyId)?.nit ?? "";
  const compras = useMemo<CompraDian[]>(() => documentosDelToken(docsToken, nitEmpresa, sentido), [docsToken, nitEmpresa, sentido]);
  const periodo = useMemo(() => {
    const fechas = compras.map((c) => c.fecha).filter((f): f is string => !!f).sort();
    if (!fechas.length) return null;
    const ini = fechas[0]!;
    const [a, m] = ini.split("-").map(Number) as [number, number];
    const fin = new Date(Date.UTC(a, m, 0)).toISOString().slice(0, 10);
    return { desde: `${a}-${String(m).padStart(2, "0")}-01`, hasta: fin };
  }, [compras]);

  if (!companyId) return <EmptyCompany />;

  async function cargar(file: File | null) {
    if (!file) return;
    try {
      const l = leerTokenDian(await file.arrayBuffer());
      setArchivo(file.name);
      setDocsToken(l.documentos);
      setResultado(null);
      setAviso(l.advertencias.join(" ") || null);
      const cuenta = (s: Sentido) => documentosDelToken(l.documentos, nitEmpresa, s).length;
      setResumenToken(
        `${l.documentos.length} registros en el token: ${cuenta("compras")} documentos recibidos (compras) y ${cuenta("ventas")} emitidos (ventas). Se ignoran los acuses de la DIAN y la nómina electrónica.`,
      );
      if (!cuenta("compras") && !cuenta("ventas")) toast.error("El token no trae documentos de esta empresa. Revise el archivo y la empresa activa.");
    } catch (e) {
      toast.error(e instanceof Error ? e.message : "No se pudo leer el token.");
    }
  }

  /** Lee de Siigo todas las páginas de un endpoint (varias llamadas seguidas, sin tope de 6.000). */
  async function leerSiigo(endpoint: EndpointSiigo, desde: string): Promise<{ registros: DocSiigoResumen[]; noDisponible: boolean }> {
    const registros: DocSiigoResumen[] = [];
    let pagina: number | null = 1;
    let total = 0;
    while (pagina) {
      const r: Awaited<ReturnType<typeof siigoPaginas>> = await siigoPaginas({ data: { companyId: companyId!, endpoint, desde, pagina } });
      if (r.noDisponible) return { registros, noDisponible: true };
      registros.push(...r.registros);
      total += r.escaneadas;
      setProgreso(`Leyendo Siigo (${endpoint}): ${total} documentos…`);
      pagina = r.siguientePagina;
    }
    return { registros, noDisponible: false };
  }

  async function cruzar() {
    if (!periodo || !companyId) return;
    setTrabajando(true);
    setProgreso("");
    try {
      const registradas: Registrada[] = [];
      const avisos: string[] = [];
      if (sentido === "compras") {
        // Herramienta: facturas de compra (cualquier estado) desde 90 días antes del periodo.
        const desdeLectura = new Date(`${periodo.desde}T00:00:00Z`);
        desdeLectura.setUTCDate(desdeLectura.getUTCDate() - 90);
        for (let from = 0; ; from += 1000) {
          const { data, error } = await supabase
            .from("invoices")
            .select("id, prefix, number, provider_nit, cufe, status, siigo_id, siigo_number, siigo_status, total, issue_date")
            .eq("company_id", companyId)
            .eq("doc_kind", "compra")
            .gte("issue_date", desdeLectura.toISOString().slice(0, 10))
            .order("id")
            .range(from, from + 999);
          if (error) throw new Error(error.message);
          for (const f of data ?? []) {
            const enSiigo = !!(f.siigo_id || f.siigo_number || f.siigo_status === "sincronizada" || f.status === "sincronizada" || f.status === "historico");
            registradas.push({
              origen: enSiigo ? "siigo" : "herramienta",
              fuente: "app",
              nit: String(f.provider_nit ?? ""),
              factura: [f.prefix, f.number].filter(Boolean).join(""),
              cufe: f.cufe,
              fecha: f.issue_date,
              total: f.total != null ? Number(f.total) : null,
              etiqueta: [f.prefix, f.number].filter(Boolean).join("-") || "Sin número",
              id: f.id,
              estado: String(f.status ?? ""),
            });
          }
          if ((data ?? []).length < 1000) break;
        }
      }
      // Siigo en vivo. Compras: facturas de compra y notas débito (ahí se registran las notas crédito de proveedor).
      // Ventas: facturas de venta y notas crédito.
      const endpoints: EndpointSiigo[] = sentido === "compras" ? ["purchases", "debit-notes"] : ["invoices", "credit-notes"];
      for (const ep of endpoints) {
        const { registros, noDisponible } = await leerSiigo(ep, periodo.desde);
        if (noDisponible) {
          avisos.push(`Siigo no ofrece «${ep}» por su API: las notas de ese tipo no se pueden leer automáticamente.`);
          continue;
        }
        for (const c of registros)
          registradas.push({
            origen: "siigo",
            fuente: "api",
            nit: c.nit,
            factura: c.factura,
            cufe: c.cufe,
            fecha: c.date,
            total: c.total,
            etiqueta: c.name ?? c.factura ?? "Siigo",
            ...(c.id ? { id: c.id } : {}),
            estado: "siigo",
            esNota: c.esNota,
          });
      }
      if (sentido === "ventas") {
        const api = registradas.filter((r) => r.fuente === "api");
        const conCufe = api.filter((r) => r.cufe).length;
        if (api.length === 0) avisos.push("Siigo no devolvió facturas de venta del periodo: el cruce de ventas no es confiable.");
        else if (conCufe < api.length * 0.5)
          avisos.push(`Siigo entregó el CUFE solo en ${conCufe} de ${api.length} documentos: las ventas «faltantes» pueden ser falsas porque el número electrónico no coincide con el de Siigo.`);
      }
      setAviso(avisos.join(" ") || null);
      setResultado(conciliar(compras, registradas, periodo, sentido));
    } catch (e) {
      toast.error(e instanceof Error ? e.message : "No fue posible cruzar.");
    } finally {
      setTrabajando(false);
      setProgreso("");
    }
  }

  async function eliminarBorradores() {
    const ids = (resultado?.borradoresYaEnSiigo ?? []).map((b) => b.id).filter((x): x is string => !!x);
    if (!ids.length || !companyId) return;
    if (!window.confirm(`Se eliminarán ${ids.length} borrador(es) cuya factura YA está registrada en Siigo. ¿Continuar?`)) return;
    setBorrando(true);
    try {
      const { data, error } = await supabase
        .from("invoices")
        .delete()
        .in("id", ids)
        .eq("company_id", companyId)
        .in("status", ["borrador", "error"])
        .is("voucher_number", null)
        .is("siigo_id", null)
        .neq("siigo_status", "sincronizada")
        .select("id");
      if (error) throw new Error(error.message);
      toast.success(`${(data ?? []).length} borrador(es) eliminados.`);
      await queryClient.invalidateQueries({ queryKey: ["borradores", companyId] });
      setResultado(null);
    } catch (e) {
      toast.error(e instanceof Error ? e.message : "No se pudieron eliminar.");
    } finally {
      setBorrando(false);
    }
  }

  function descargar() {
    if (!resultado) return;
    const wb = XLSX.utils.book_new();
    const doc = (d: ResultadoConciliacion["documentos"][number]) => ({
      Estado: d.estado === "en_siigo" ? "Registrada en Siigo" : d.estado === "solo_herramienta" ? "Solo en la herramienta" : "FALTA registrar",
      Tipo: CLASE[d.doc.clase],
      "NIT emisor": d.doc.nitEmisor,
      Emisor: d.doc.nombreEmisor,
      Documento: `${d.doc.prefijo}${d.doc.folio}`,
      Fecha: d.doc.fecha ?? "",
      IVA: d.doc.iva,
      Total: d.doc.total,
      "Registro Siigo": d.siigo.map((x) => x.etiqueta).join(" · "),
      "Registro herramienta": d.herramienta.map((x) => `${x.etiqueta} (${x.estado})`).join(" · "),
      "Diferencia de total (herramienta − DIAN)": d.diferenciaTotal ?? "",
      CUFE: d.doc.cufe,
    });
    XLSX.utils.book_append_sheet(wb, XLSX.utils.json_to_sheet(resultado.documentos.map(doc)), "DIAN vs registro");
    XLSX.utils.book_append_sheet(
      wb,
      XLSX.utils.json_to_sheet(resultado.sobrantes.map((r) => ({ Origen: r.origen, Registro: r.etiqueta, "NIT": r.nit, Factura: r.factura, Fecha: r.fecha ?? "", Total: r.total ?? "" }))),
      "Sobrantes (no están en la DIAN)",
    );
    XLSX.utils.book_append_sheet(
      wb,
      XLSX.utils.json_to_sheet(resultado.duplicadas.flatMap((d) => d.registros.map((r) => ({ Origen: d.origen, Clave: d.clave, Registro: r.etiqueta, Fecha: r.fecha ?? "", Total: r.total ?? "" })))),
      "Duplicadas",
    );
    XLSX.writeFile(wb, `Conciliacion_DIAN_${periodo?.desde.slice(0, 7) ?? "mes"}.xlsx`);
  }

  const r = resultado?.resumen;
  const tarjeta = (titulo: string, valor: number, tono: "ok" | "warn" | "bad" | "info") => (
    <div className={`rounded-lg border p-3 ${tono === "bad" ? "border-destructive/40 bg-destructive/5" : tono === "warn" ? "border-amber-300 bg-amber-50 dark:bg-amber-950/30" : tono === "ok" ? "border-emerald-300 bg-emerald-50 dark:bg-emerald-950/30" : "border-border bg-card"}`}>
      <div className="text-xs text-muted-foreground">{titulo}</div>
      <div className="text-2xl font-semibold tabular-nums">{valor}</div>
    </div>
  );

  return (
    <div className="space-y-6">
      <div>
        <h1 className="text-xl font-semibold">Conciliación DIAN · compras y ventas del mes</h1>
        <p className="mt-1 text-sm text-muted-foreground">
          Cargue el token de la DIAN (el .zip o el .xlsx tal como se descarga). Las compras (lo recibido) se cruzan con Siigo y
          con la herramienta; las ventas (lo emitido) con las facturas y notas crédito de Siigo. Le dice cuáles faltan, cuáles sobran y cuáles están duplicadas.
        </p>
      </div>

      <div className="rounded-lg border bg-card p-4">
        <label className="flex cursor-pointer items-center gap-2 text-sm font-medium">
          <FileUp className="size-4" /> Token de la DIAN (.zip o .xlsx)
          <input type="file" accept=".zip,.xlsx" className="text-xs" onChange={(e) => void cargar(e.target.files?.[0] ?? null)} />
        </label>
        {archivo ? <p className="mt-2 text-xs text-muted-foreground"><strong>{archivo}</strong> · {resumenToken}</p> : null}
        {periodo ? <p className="mt-1 text-xs text-muted-foreground">Periodo detectado: {fecha(periodo.desde)} al {fecha(periodo.hasta)}.</p> : null}
        {aviso ? <p className="mt-1 text-xs text-amber-700">{aviso}</p> : null}
        {progreso ? <p className="mt-1 text-xs text-muted-foreground">{progreso}</p> : null}
        <div className="mt-3 inline-flex rounded-md border p-0.5 text-sm">
          {(["compras", "ventas"] as const).map((k) => (
            <button
              key={k}
              type="button"
              className={`rounded px-3 py-1 ${sentido === k ? "bg-primary text-primary-foreground" : "text-muted-foreground"}`}
              onClick={() => { setSentido(k); setResultado(null); }}
            >
              {k === "compras" ? `Compras (${documentosDelToken(docsToken, nitEmpresa, "compras").length})` : `Ventas (${documentosDelToken(docsToken, nitEmpresa, "ventas").length})`}
            </button>
          ))}
        </div>
        <div className="mt-3 flex flex-wrap gap-2">
          <Button disabled={!compras.length || trabajando} onClick={() => void cruzar()}>
            {trabajando ? <Loader2 className="size-4 animate-spin" /> : <CheckCircle2 className="size-4" />} {sentido === "compras" ? "Cruzar con Siigo y la herramienta" : "Cruzar con las ventas de Siigo"}
          </Button>
          <Button variant="outline" disabled={!resultado} onClick={descargar}>
            <Download className="size-4" /> Descargar Excel
          </Button>
        </div>
      </div>

      {resultado && r ? (
        <>
          <div className="grid gap-3 sm:grid-cols-3 lg:grid-cols-6">
            {tarjeta(sentido === "compras" ? "Compras en la DIAN" : "Ventas en la DIAN", r.dian, "info")}
            {tarjeta("Registradas en Siigo", r.enSiigo, "ok")}
            {tarjeta("Solo en la herramienta", r.soloHerramienta, "warn")}
            {tarjeta("Faltan por registrar", r.faltantes, r.faltantes ? "bad" : "ok")}
            {tarjeta("Sobrantes (no están en la DIAN)", r.sobrantes, r.sobrantes ? "warn" : "ok")}
            {tarjeta("Duplicadas", r.duplicadas, r.duplicadas ? "bad" : "ok")}
          </div>

          {r.borradoresYaEnSiigo ? (
            <div className="flex flex-wrap items-center justify-between gap-3 rounded-lg border border-amber-300 bg-amber-50 p-3 text-sm dark:bg-amber-950/30">
              <span className="flex items-center gap-2"><AlertTriangle className="size-4" /> {r.borradoresYaEnSiigo} borrador(es) de la herramienta ya están registrados en Siigo: {resultado.borradoresYaEnSiigo.map((b) => b.etiqueta).join(", ")}.</span>
              <Button variant="destructive" size="sm" disabled={borrando} onClick={() => void eliminarBorradores()}>
                {borrando ? <Loader2 className="size-4 animate-spin" /> : <Trash2 className="size-4" />} Eliminar esos borradores
              </Button>
            </div>
          ) : null}

          <Seccion titulo={`Faltan por registrar (${r.faltantes})`} abierta={r.faltantes > 0}>
            <TablaDocs docs={resultado.documentos.filter((d) => d.estado === "faltante")} />
          </Seccion>
          <Seccion titulo={`Solo en la herramienta, sin Siigo (${r.soloHerramienta})`} abierta={r.soloHerramienta > 0}>
            <TablaDocs docs={resultado.documentos.filter((d) => d.estado === "solo_herramienta")} mostrarHerramienta />
          </Seccion>
          <Seccion titulo={`Sobrantes: registradas que no están en la DIAN (${r.sobrantes})`} abierta={r.sobrantes > 0}>
            <TablaRegistradas filas={resultado.sobrantes} />
          </Seccion>
          <Seccion titulo={`Duplicadas (${r.duplicadas})`} abierta={r.duplicadas > 0}>
            <TablaRegistradas filas={resultado.duplicadas.flatMap((d) => d.registros)} />
          </Seccion>
          <Seccion titulo={`Registradas en Siigo (${r.enSiigo})`} abierta={false}>
            <TablaDocs docs={resultado.documentos.filter((d) => d.estado === "en_siigo")} mostrarSiigo />
          </Seccion>
        </>
      ) : null}
    </div>
  );
}

function Seccion({ titulo, abierta, children }: { titulo: string; abierta: boolean; children: React.ReactNode }) {
  return (
    <details open={abierta} className="rounded-lg border bg-card">
      <summary className="cursor-pointer px-4 py-2 text-sm font-medium">{titulo}</summary>
      <div className="overflow-x-auto px-4 pb-3">{children}</div>
    </details>
  );
}

function TablaDocs({ docs, mostrarHerramienta, mostrarSiigo }: { docs: ResultadoConciliacion["documentos"]; mostrarHerramienta?: boolean; mostrarSiigo?: boolean }) {
  if (!docs.length) return <p className="py-2 text-sm text-muted-foreground">Ninguna.</p>;
  return (
    <table className="w-full min-w-[800px] text-xs">
      <thead className="text-left text-muted-foreground">
        <tr><th className="py-1">Tipo</th><th>Emisor</th><th>NIT</th><th>Documento</th><th>Fecha</th><th className="text-right">Total</th>{mostrarHerramienta ? <th>En la herramienta</th> : null}{mostrarSiigo ? <th>En Siigo</th> : null}</tr>
      </thead>
      <tbody className="divide-y">
        {docs.map((d) => (
          <tr key={d.doc.cufe}>
            <td className="py-1">{CLASE[d.doc.clase]}</td>
            <td className="max-w-[260px] truncate" title={d.doc.nombreEmisor}>{d.doc.nombreEmisor}</td>
            <td className="font-mono">{d.doc.nitEmisor}</td>
            <td className="font-mono">{d.doc.prefijo}{d.doc.folio}</td>
            <td>{d.doc.fecha ? fecha(d.doc.fecha) : "—"}</td>
            <td className="text-right font-mono">{cop(d.doc.total)}</td>
            {mostrarHerramienta ? <td>{d.herramienta.map((h) => `${h.etiqueta} (${h.estado})`).join(" · ")}{d.diferenciaTotal != null ? ` · difiere ${cop(d.diferenciaTotal)}` : ""}</td> : null}
            {mostrarSiigo ? <td>{d.siigo.map((s) => s.etiqueta).join(" · ")}</td> : null}
          </tr>
        ))}
      </tbody>
    </table>
  );
}

function TablaRegistradas({ filas }: { filas: Registrada[] }) {
  if (!filas.length) return <p className="py-2 text-sm text-muted-foreground">Ninguna.</p>;
  return (
    <table className="w-full min-w-[700px] text-xs">
      <thead className="text-left text-muted-foreground"><tr><th className="py-1">Origen</th><th>Registro</th><th>NIT</th><th>Factura</th><th>Fecha</th><th className="text-right">Total</th></tr></thead>
      <tbody className="divide-y">
        {filas.map((f, i) => (
          <tr key={`${f.origen}-${f.id ?? f.etiqueta}-${i}`}>
            <td className="py-1">{f.origen === "siigo" ? "Siigo" : "Herramienta"}</td>
            <td className="font-mono">{f.etiqueta}</td>
            <td className="font-mono">{f.nit}</td>
            <td className="font-mono">{f.factura}</td>
            <td>{f.fecha ? fecha(f.fecha) : "—"}</td>
            <td className="text-right font-mono">{f.total != null ? cop(f.total) : "—"}</td>
          </tr>
        ))}
      </tbody>
    </table>
  );
}
