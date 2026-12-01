import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { beforeAll, describe, expect, it } from "vitest";
import { matchesTool } from "../src/hooks/runner.js";
import { BashParser } from "../src/policy/bash-parser.js";
import { type PermissionMode, PolicyEngine, type RuleSet } from "../src/policy/engine.js";
import { matchMcpRule, parseRule } from "../src/policy/rules.js";
import { loadSettings } from "../src/policy/settings.js";
import type { ToolUseBlock } from "../src/providers/canonical.js";

let parser: BashParser;
beforeAll(async () => {
  parser = await BashParser.create();
});

const engine = (rules: Partial<RuleSet> = {}, mode: PermissionMode = "default", mcpReadOnly: string[] = []) =>
  new PolicyEngine({ workspace: "/work/repo", mode, rules: { allow: [], ask: [], deny: [], ...rules }, mcpReadOnly }, parser);
const mcp = (e: PolicyEngine, name: string) => {
  const call: ToolUseBlock = { type: "tool_use", id: "x", name, input: {} };
  return e.evaluate(call, { kind: "mcp", server: name.split("__")[1]! }).kind;
};

describe("reglas MCP", () => {
  it("comodín solo en nombres mcp__", () => {
    expect(parseRule("mcp__gh__get_*").tool).toBe("mcp__gh__get_*");
    expect(() => parseRule("Bash*")).toThrow(/Invalid permission rule/);
  });

  it("nombre exacto, servidor entero y comodín", () => {
    expect(matchMcpRule("mcp__gh__get_issue", "mcp__gh__get_issue", "gh")).toBe(true);
    expect(matchMcpRule("mcp__gh", "mcp__gh__create_issue", "gh")).toBe(true);
    expect(matchMcpRule("mcp__gh", "mcp__ghx__a", "ghx")).toBe(false);
    expect(matchMcpRule("mcp__gh__get_*", "mcp__gh__get_issue", "gh")).toBe(true);
    expect(matchMcpRule("mcp__gh__get_*", "mcp__gh__create_issue", "gh")).toBe(false);
    expect(matchMcpRule("mcp__*", "mcp__db__query", "db")).toBe(true);
  });

  it("matriz modo × regla", () => {
    const t = "mcp__gh__create_issue";
    // Sin reglas: pregunta; plan deniega; bypass permite.
    expect(mcp(engine(), t)).toBe("ask");
    expect(mcp(engine({}, "acceptEdits"), t)).toBe("ask");
    expect(mcp(engine({}, "plan"), t)).toBe("deny");
    expect(mcp(engine({}, "bypass"), t)).toBe("allow");
    // allow por servidor; ask más concreto gana a allow; deny gana a todo, también a bypass.
    expect(mcp(engine({ allow: ["mcp__gh"] }), t)).toBe("allow");
    expect(mcp(engine({ allow: ["mcp__gh"], ask: ["mcp__gh__create_*"] }), t)).toBe("ask");
    expect(mcp(engine({ allow: ["mcp__gh"], deny: [t] }, "bypass"), t)).toBe("deny");
    // Una regla con especificador no aplica a tools MCP.
    expect(mcp(engine({ allow: ["mcp__gh(x)"] }), t)).toBe("ask");
  });

  it("plan: solo mcp.readOnly, y ni allow ni bypass las abren; deny gana a readOnly", () => {
    const ro = ["mcp__gh__get_*"];
    expect(mcp(engine({}, "plan", ro), "mcp__gh__get_issue")).toBe("allow");
    expect(mcp(engine({ allow: ["mcp__gh"] }, "plan", ro), "mcp__gh__create_issue")).toBe("deny");
    expect(mcp(engine({ deny: ["mcp__gh__get_issue"] }, "plan", ro), "mcp__gh__get_issue")).toBe("deny");
    // Fuera de plan, readOnly no permite nada por sí solo.
    expect(mcp(engine({}, "default", ro), "mcp__gh__get_issue")).toBe("ask");
  });

  it("los subagentes en plan heredan readOnly; las reglas 'siempre' se suman", () => {
    const e = engine({}, "default", ["mcp__gh__get_*"]);
    expect(mcp(e.derive("plan"), "mcp__gh__get_issue")).toBe("allow");
    const call: ToolUseBlock = { type: "tool_use", id: "x", name: "mcp__gh__create_issue", input: {} };
    expect(e.suggestRule(call, { kind: "mcp", server: "gh" })).toBe("mcp__gh__create_issue");
    e.addSessionRule("allow", "mcp__gh__create_issue");
    expect(mcp(e, "mcp__gh__create_issue")).toBe("allow");
  });
});

describe("mcp.readOnly en settings", () => {
  it("de usuario y local sí; del settings versionado del proyecto, no", () => {
    const home = os.homedir();
    const ws = mkdtempSync(path.join(os.tmpdir(), "harness-ro-"));
    const w = (f: string, d: unknown) => {
      mkdirSync(path.dirname(f), { recursive: true });
      writeFileSync(f, JSON.stringify(d));
    };
    w(path.join(home, ".harness", "settings.json"), { mcp: { readOnly: ["mcp__a"] } });
    w(path.join(ws, ".harness", "settings.json"), { mcp: { readOnly: ["mcp__b"] } });
    w(path.join(ws, ".harness", "settings.local.json"), { mcp: { readOnly: ["mcp__c"] } });
    const s = loadSettings(ws);
    expect(s.mcpReadOnly).toEqual(["mcp__a", "mcp__c"]);
    expect(s.warnings).toEqual([expect.stringMatching(/Ignored "mcp.readOnly"/)]);
  });
});

describe("matcher de hooks", () => {
  it("admite comodín", () => {
    expect(matchesTool("mcp__gh__*", "mcp__gh__get_issue")).toBe(true);
    expect(matchesTool("Bash|mcp__db__*", "mcp__db__query")).toBe(true);
    expect(matchesTool("mcp__gh__*", "mcp__ghx__a")).toBe(false);
    expect(matchesTool("Edit", "Edit")).toBe(true);
  });
});
