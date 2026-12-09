import { describe, expect, it } from "vitest";
import { partitionSelectableAccounts, resolveOperationalAccount, evaluarCuenta, type PucAccount } from "./puc-hierarchy";

// PUC importado sin la columna de cuenta padre (parent_code vacío): la jerarquía sale del código.
const puc = (): PucAccount[] => [
  { code: "7435", name: "Transporte", active: true, is_movement: true },
  { code: "743502", name: "Servicio transporte y fletes", active: true, is_movement: true },
  { code: "74350201", name: "Fletes", active: true, is_movement: true },
  { code: "743503", name: "Servicio eléctrico", active: true, is_movement: true },
  { code: "74350301", name: "Energía", active: true, is_movement: true },
  { code: "74350302", name: "Alumbrado", active: true, is_movement: true },
  { code: "621029", name: "Vidrios y Aluminio", active: true, is_movement: true },
];

describe("jerarquía del PUC por código (sin parent_code)", () => {
  it("una cuenta con hijas no es seleccionable: solo las que reciben movimiento", () => {
    const { mov, padres } = partitionSelectableAccounts(puc());
    expect(mov.map((a) => a.code).sort()).toEqual(["621029", "74350201", "74350301", "74350302"]);
    expect(padres.map((a) => a.code).sort()).toEqual(["7435", "743502", "743503"]);
  });
  it("743502 (un solo auxiliar) se resuelve sola a 74350201", () => {
    const r = resolveOperationalAccount(puc(), "743502");
    expect(r).toMatchObject({ valid: true, operationalAccount: "74350201", result: "RESUELTA A AUXILIAR" });
  });
  it("743503 (dos auxiliares) pide elegir: no adivina", () => {
    const r = resolveOperationalAccount(puc(), "743503");
    expect(r.valid).toBe(false);
    expect(r.result).toBe("REQUIERE SELECCIÓN");
    expect(r.candidates.map((a) => a.code).sort()).toEqual(["74350301", "74350302"]);
  });
  it("una cuenta sin hijas sigue siendo válida tal cual", () => {
    expect(resolveOperationalAccount(puc(), "621029")).toMatchObject({ valid: true, operationalAccount: "621029", result: "VÁLIDA" });
    expect(evaluarCuenta(puc(), "621029").permiteMovimiento).toBe(true);
  });
});
