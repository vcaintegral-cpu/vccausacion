import { describe, expect, it, vi } from "vitest";
import { renderToString } from "react-dom/server";

const state = vi.hoisted(() => ({ allowed: true }));
vi.mock("@/integrations/supabase/client", () => ({ supabase: { rpc: vi.fn() } }));
vi.mock("@tanstack/react-query", () => ({
  useQuery: (options: { queryKey: string[]; enabled?: boolean }) => options.queryKey[0] === "company-directory-permission"
    ? { data: state.allowed }
    : { data: state.allowed ? { total: 2, users: [
      { id: "u1", name: "Ana", email: "ana@example.test", companies: [{ id: "c1", name: "Empresa actual", nit: "123", role: "Propietario" }, { id: "c2", name: "Empresa futura", nit: "456", role: "member" }] },
      { id: "u2", name: "Luis", email: "luis@example.test", companies: [] },
    ] } : undefined },
}));
import { UsuariosEmpresasPanel } from "./usuarios-empresas-panel";

describe("Consulta administrativa de empresas", () => {
  it("muestra todas las empresas de cada usuario y usuarios sin empresa", () => {
    state.allowed = true;
    const html = renderToString(<UsuariosEmpresasPanel />);
    expect(html).toContain("Empresa actual");
    expect(html).toContain("Empresa futura");
    expect(html).toContain("ana@example.test");
    expect(html).toContain("Luis");
    expect(html).toContain("Sin empresas asignadas");
  });
  it("no muestra el directorio a una cuenta sin permiso", () => {
    state.allowed = false;
    expect(renderToString(<UsuariosEmpresasPanel />)).toBe("");
  });
});