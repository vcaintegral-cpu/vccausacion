import { describe, expect, it, vi } from "vitest";

vi.mock("@/integrations/supabase/client", () => ({
  supabase: { origen: "navegador", from: () => "tabla-navegador", rpc: () => "rpc-navegador" },
}));

import {
  conClienteDeServicio,
  PilotoOcupadoError,
  PLAZO_TURNO_MS,
  supabase,
} from "./db-contextual";
import { registrarPaso, registroDeExcepcion, siguientePaso, type PasoRegistro } from "./piloto";

describe("cliente de base de datos contextual", () => {
  it("fuera del piloto usa el cliente del navegador", () => {
    expect((supabase as unknown as { origen: string }).origen).toBe("navegador");
    expect(supabase.from("x" as never)).toBe("tabla-navegador");
  });

  it("dentro del piloto usa el cliente de servicio y después vuelve al del navegador", async () => {
    const servicio = {
      origen: "servicio",
      from: () => "tabla-servicio",
      rpc: () => "rpc-servicio",
    };
    const dentro = await conClienteDeServicio(servicio, async () => [
      (supabase as unknown as { origen: string }).origen,
      supabase.from("x" as never),
      (supabase.rpc as unknown as (f: string) => string)("f"),
    ]);
    expect(dentro).toEqual(["servicio", "tabla-servicio", "rpc-servicio"]);
    expect((supabase as unknown as { origen: string }).origen).toBe("navegador");
  });

  it("no permite dos ejecuciones del piloto al mismo tiempo y libera el cliente si falla", async () => {
    const servicio = { origen: "servicio" };
    await expect(
      conClienteDeServicio(servicio, () => conClienteDeServicio(servicio, async () => 1)),
    ).rejects.toThrow(/en curso/);
    expect((supabase as unknown as { origen: string }).origen).toBe("navegador");
    await expect(
      conClienteDeServicio(servicio, async () => Promise.reject(new Error("falla"))),
    ).rejects.toThrow("falla");
    expect((supabase as unknown as { origen: string }).origen).toBe("navegador");
  });

  it("un turno abandonado (llamada cortada) caduca y no bloquea para siempre", async () => {
    vi.useFakeTimers();
    try {
      // La llamada cortada nunca termina: su `finally` no se ejecuta.
      void conClienteDeServicio({ origen: "cortada" }, () => new Promise<never>(() => undefined));
      const nueva = () =>
        conClienteDeServicio(
          { origen: "nueva" },
          async () => (supabase as unknown as { origen: string }).origen,
        );
      await expect(nueva()).rejects.toThrow(PilotoOcupadoError);
      vi.advanceTimersByTime(PLAZO_TURNO_MS);
      await expect(nueva()).resolves.toBe("nueva");
      expect((supabase as unknown as { origen: string }).origen).toBe("navegador");
    } finally {
      vi.useRealTimers();
    }
  });

  it("encontrar el piloto ocupado no gasta intentos del paso", () => {
    let pasos: PasoRegistro[] = [];
    for (let i = 0; i < 3; i++)
      pasos = registrarPaso(pasos, {
        ...registroDeExcepcion("siigo_compras", new PilotoOcupadoError()),
        inicio: "",
        fin: "",
      });
    expect(pasos[0]).toMatchObject({ estado: "pendiente" });
    expect(pasos[0]!.intentos).toBeUndefined();
    expect(registroDeExcepcion("siigo_compras", new Error("falla")).estado).toBe("error");
    expect(siguientePaso(pasos)).not.toBeNull();
  });
});
