import { describe, expect, it } from "vitest";
import { plain, createTheme } from "../src/ui/theme.js";
import { startupLine } from "../src/ui/startup.js";

const none = { total: 0, project: 0 };

describe("resumen de arranque", () => {
  it("no muestra nada si no hay elementos cargados", () => {
    expect(startupLine({ skills: none, agents: none, hooks: none, mcp: none }, plain)).toBe("");
  });

  it("cuenta por tipo sin nombres y en singular o plural", () => {
    const line = startupLine({ skills: { total: 1, project: 0 }, agents: { total: 2, project: 0 }, hooks: { total: 4, project: 0 }, mcp: none }, plain);
    expect(line).toBe("▌ 1 skill · 2 agentes · 4 hooks\n");
  });

  it("marca los elementos de proyecto con el total de proyecto", () => {
    const line = startupLine({ skills: { total: 3, project: 2 }, agents: none, hooks: { total: 1, project: 1 }, mcp: { total: 2, project: 1 } }, plain);
    expect(line).toBe("▌ 3 skills · 1 hook · 2 servidores MCP   ⚑ 4 de proyecto\n");
  });

  it("omite los tipos vacíos", () => {
    const line = startupLine({ skills: none, agents: { total: 1, project: 0 }, hooks: none, mcp: none }, plain);
    expect(line).toBe("▌ 1 agente\n");
  });

  it("con color, los números van en acento y la marca de proyecto en aviso", () => {
    const line = startupLine({ skills: { total: 2, project: 1 }, agents: none, hooks: none, mcp: none }, createTheme(true));
    expect(line).toContain("\x1b[");
    expect(line).toContain("⚑ 1 de proyecto");
  });
});
