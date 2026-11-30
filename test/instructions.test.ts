import { mkdtempSync, realpathSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { SYSTEM_PROMPT, buildSystemPrompt, loadInstructions } from "../src/context/instructions.js";

const tmp = () => realpathSync(mkdtempSync(path.join(os.tmpdir(), "lab-instructions-")));

describe("instrucciones del proyecto: AGENTS.md y, por compatibilidad, CLAUDE.md", () => {
  it("sin AGENTS.md, lee CLAUDE.md y lo marca con su nombre", () => {
    const ws = tmp();
    writeFileSync(path.join(ws, "CLAUDE.md"), "Usa siempre comillas dobles.\n");
    expect(loadInstructions(ws)).toBe('# Project instructions\n<project_instructions path="CLAUDE.md">\nUsa siempre comillas dobles.\n</project_instructions>');
  });

  it("con los dos, gana AGENTS.md y CLAUDE.md no entra", () => {
    const ws = tmp();
    writeFileSync(path.join(ws, "AGENTS.md"), "Responde en español.\n");
    writeFileSync(path.join(ws, "CLAUDE.md"), "Responde en inglés.\n");
    const text = loadInstructions(ws)!;
    expect(text).toContain('path="AGENTS.md"');
    expect(text).not.toContain("inglés");
  });

  it("un AGENTS.md vacío no da paso a CLAUDE.md: no hay instrucciones", () => {
    const ws = tmp();
    writeFileSync(path.join(ws, "AGENTS.md"), "  \n");
    writeFileSync(path.join(ws, "CLAUDE.md"), "Algo.\n");
    expect(loadInstructions(ws)).toBeNull();
  });

  it("un solo constructor: prompt base con el workspace, instrucciones, catálogo y lo del subagente, en ese orden", () => {
    const ws = tmp();
    writeFileSync(path.join(ws, "CLAUDE.md"), "Regla del proyecto.\n");
    const parts = buildSystemPrompt({ workspace: ws, skillCatalog: "# Skills\n- x", extra: "# Subagent\n..." }).map((p) => p.text);
    expect(parts[0]).toBe(`${SYSTEM_PROMPT}\nWorkspace: ${ws}`);
    expect(parts[1]).toContain("Regla del proyecto.");
    expect(parts.slice(2)).toEqual(["# Skills\n- x", "# Subagent\n..."]);
    // Sin instrucciones ni catálogo, solo el prompt base.
    const bare = tmp();
    expect(buildSystemPrompt({ workspace: bare, skillCatalog: null }).map((p) => p.text)).toEqual([`${SYSTEM_PROMPT}\nWorkspace: ${bare}`]);
  });
});
