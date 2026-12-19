import { useQuery } from "@tanstack/react-query";
import { useState } from "react";
import { z } from "zod";
import { supabase } from "@/integrations/supabase/client";
import { Button } from "@/components/ui/button";

export const directorioSchema = z.object({
  total: z.number(),
  users: z.array(z.object({
    id: z.string(), email: z.string().nullable(), name: z.string().nullable(),
    companies: z.array(z.object({ id: z.string(), name: z.string(), nit: z.string().nullable(), role: z.string() })),
  })),
});

export function UsuariosEmpresasPanel() {
  const [offset, setOffset] = useState(0);
  const permiso = useQuery({
    queryKey: ["company-directory-permission"],
    queryFn: async () => {
      const { data, error } = await supabase.rpc("can_read_company_directory");
      if (error) throw error;
      return data;
    },
  });
  const directorio = useQuery({
    queryKey: ["company-directory", offset], enabled: permiso.data === true,
    queryFn: async () => {
      const { data, error } = await supabase.rpc("company_directory", { _offset: offset });
      if (error) throw error;
      return directorioSchema.parse(data);
    },
  });
  if (permiso.isError) return <p role="alert" className="text-sm text-destructive">No se pudo comprobar el permiso de consulta. <Button variant="outline" onClick={() => void permiso.refetch()}>Reintentar consulta</Button></p>;
  if (permiso.data !== true) return null;
  return (
    <section className="space-y-4 rounded-lg border border-border bg-card p-5" aria-label="Usuarios y sus empresas">
      <div>
        <h2 className="text-lg font-semibold">Usuarios y sus empresas</h2>
        <p className="text-sm text-muted-foreground">Consulta de todas las empresas actuales y futuras. No otorga permisos para modificar sus datos contables.</p>
      </div>
      <Button variant="outline" disabled={directorio.isFetching} onClick={() => void directorio.refetch()}>Actualizar usuarios y empresas</Button>
      {directorio.isPending && <p role="status">Consultando usuarios y empresas…</p>}
      {directorio.isError && <p role="alert" className="text-destructive">No se pudieron consultar los usuarios y empresas. Pulsa Actualizar para reintentar.</p>}
      {directorio.data && <>
        <p className="text-sm text-muted-foreground">{directorio.data.total} usuarios · Página {Math.floor(offset / 50) + 1}</p>
        <div className="overflow-x-auto">
          <table className="w-full text-left text-sm">
            <thead className="border-b border-border"><tr><th className="p-3">Usuario</th><th className="p-3">Correo</th><th className="p-3">Empresas · NIT · Relación</th></tr></thead>
            <tbody>
              {directorio.data.users.map((u) => <tr key={u.id} className="border-b border-border">
                <td className="p-3 align-top">{u.name || "Sin nombre registrado"}</td>
                <td className="p-3 align-top">{u.email || "Sin correo registrado"}</td>
                <td className="p-3">{u.companies.length ? <ul className="space-y-2">{u.companies.map((c) => <li key={c.id}><span className="font-medium">{c.name}</span> · {c.nit || "Sin NIT"} · {c.role}</li>)}</ul> : "Sin empresas asignadas"}</td>
              </tr>)}
            </tbody>
          </table>
        </div>
        <div className="flex gap-2">
          <Button variant="outline" disabled={offset === 0 || directorio.isFetching} onClick={() => setOffset(Math.max(0, offset - 50))}>Usuarios anteriores</Button>
          <Button variant="outline" disabled={offset + 50 >= directorio.data.total || directorio.isFetching} onClick={() => setOffset(offset + 50)}>Usuarios siguientes</Button>
        </div>
      </>}
    </section>
  );
}