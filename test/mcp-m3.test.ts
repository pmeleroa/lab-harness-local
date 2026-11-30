import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import { type Harness, createHarness } from "../src/index.js";
import { loadSettings } from "../src/policy/settings.js";
import { createCommands, mcpPromptArgs, type ReplContext } from "../src/repl/commands.js";
import { plain } from "../src/ui/theme.js";
import { FakeProvider, type Script, text, use } from "./fake-provider.js";

const FIXTURE = fileURLToPath(new URL("./fixtures/mcp-server.mjs", import.meta.url));
const harnesses: Harness[] = [];
afterEach(() => harnesses.splice(0).forEach((h) => h.dispose()));

async function harness(script: Script, permissionMode: "default" | "plan" | "bypass" = "default") {
  const ws = mkdtempSync(path.join(os.tmpdir(), "harness-mcp-m3-"));
  writeFileSync(path.join(ws, ".mcp.json"), JSON.stringify({ mcpServers: { fake: { command: process.execPath, args: [FIXTURE] } } }));
  const provider = new FakeProvider(script);
  const h = await createHarness({ workspace: ws, sandbox: "none", skills: false, agents: false, permissionMode, provider });
  harnesses.push(h);
  return { h, provider };
}
const results = (p: FakeProvider) => p.requests.at(-1)!.messages.flatMap((m) => m.content).filter((b) => b.type === "tool_result");

function ctx(): { ctx: ReplContext; out: string[] } {
  const out: string[] = [];
  const io = { out: (s: string) => out.push(s), err: (s: string) => out.push(s), outTheme: plain, errTheme: plain, width: () => 100 };
  return { ctx: { h: undefined, meter: undefined, contextWindow: () => 100_000, io } as unknown as ReplContext, out };
}

describe("resources MCP", () => {
  it("ListMcpResources y ReadMcpResource: se permiten también en plan y describen lo binario", async () => {
    const { h, provider } = await harness(
      (_, turn) =>
        turn === 1
          ? { content: [use("l", "ListMcpResources", {}), use("r", "ReadMcpResource", { server: "fake", uri: "fake://docs/readme" }), use("b", "ReadMcpResource", { server: "fake", uri: "fake://img/logo.png" })] }
          : { content: [text("ok")] },
      "plan",
    );
    expect(h.mcp.servers()[0]?.resources).toBe(true);
    await h.agent.run("lee");
    const [list, read, bin] = results(provider);
    expect(list?.content).toContain('fake  fake://docs/readme  "readme"  (text/markdown) - El README');
    expect(read).toMatchObject({ content: "# Fake\nLeeme." });
    expect(bin).toMatchObject({ content: "[fake://img/logo.png (image/png), binary: not shown]" });
    expect(bin?.is_error).toBeUndefined();
  });

  it("una regla deny por servidor o por tool los bloquea", async () => {
    const ws = mkdtempSync(path.join(os.tmpdir(), "harness-mcp-m3-"));
    writeFileSync(path.join(ws, ".mcp.json"), JSON.stringify({ mcpServers: { fake: { command: process.execPath, args: [FIXTURE] } } }));
    const provider = new FakeProvider((_, turn) =>
      turn === 1 ? { content: [use("r", "ReadMcpResource", { server: "fake", uri: "fake://docs/readme" }), use("l", "ListMcpResources", {})] } : { content: [text("ok")] },
    );
    const h = await createHarness({ workspace: ws, sandbox: "none", skills: false, agents: false, permissionMode: "bypass", provider, rules: { deny: ["mcp__fake", "ListMcpResources"] } });
    harnesses.push(h);
    await h.agent.run("lee");
    expect(results(provider).map((r) => r.is_error)).toEqual([true, true]);
  });
});

describe("prompts MCP", () => {
  it("argumentos por nombre y por posición; el último se queda con el resto", () => {
    const d = [{ name: "file" }, { name: "focus" }];
    expect(mcpPromptArgs(d, "src/a.ts the error handling")).toEqual({ file: "src/a.ts", focus: "the error handling" });
    expect(mcpPromptArgs(d, "focus=tests src/a.ts")).toEqual({ focus: "tests", file: "src/a.ts" });
    expect(mcpPromptArgs(d, "")).toEqual({});
  });

  it("/<servidor>:<prompt> aparece en el menú y se convierte en el prompt del servidor", async () => {
    const { h } = await harness(() => ({ content: [text("ok")] }));
    const commands = createCommands(h);
    expect(commands.list.find((c) => c.name === "/fake:review")).toMatchObject({ args: "<file> [focus]", description: "MCP fake · Revisa un fichero" });
    const { ctx: c } = ctx();
    expect(await commands.expandMcpPrompt("/fake:review src/a.ts los tests", c)).toBe("Revisa src/a.ts centrándote en los tests.");
    expect(await commands.expandMcpPrompt("/fake:nope x", c)).toBeNull();
    expect(await commands.expandMcpPrompt("hola", c)).toBeNull();
    await expect(commands.expandMcpPrompt("/fake:review", c)).rejects.toThrow(/faltan argumentos: file/);
    // Por handle: se ejecuta como prompt; con un error, se informa y no se ejecuta.
    expect(await commands.handle("/fake:review b.ts", c)).toEqual({ kind: "run", prompt: "Revisa b.ts." });
    const e = ctx();
    expect(await commands.handle("/fake:review", e.ctx)).toEqual({ kind: "done" });
    expect(e.out.join("")).toMatch(/faltan argumentos/);
  });
});

describe("carga diferida de schemas MCP", () => {
  async function deferred(script: Script, deferTools: boolean | "auto") {
    const ws = mkdtempSync(path.join(os.tmpdir(), "harness-mcp-defer-"));
    writeFileSync(path.join(ws, ".mcp.json"), JSON.stringify({ mcpServers: { fake: { command: process.execPath, args: [FIXTURE] } } }));
    mkdirSync(path.join(ws, ".harness"));
    writeFileSync(path.join(ws, ".harness", "settings.local.json"), JSON.stringify({ mcp: { deferTools } }));
    const provider = new FakeProvider(script);
    // En el lab, la CLI lee los settings y se los pasa al harness.
    const h = await createHarness({ workspace: ws, sandbox: "none", skills: false, agents: false, permissionMode: "bypass", provider, settings: loadSettings(ws) });
    harnesses.push(h);
    return { h, provider };
  }
  const names = (p: FakeProvider, i: number) => p.requests[i]!.tools.map((t) => t.name);

  it("diferidas: el modelo ve los nombres en ToolSearch, carga las que pide y las llama", async () => {
    const { h, provider } = await deferred(
      (_, turn) =>
        turn === 1
          ? { content: [use("s", "ToolSearch", { query: "select:mcp__fake__echo" })] }
          : turn === 2
            ? { content: [use("e", "mcp__fake__echo", { text: "hola" })] }
            : { content: [text("ok")] },
      true,
    );
    await h.agent.run("echo");
    expect(names(provider, 0).filter((n) => n.startsWith("mcp__"))).toEqual([]);
    const search = provider.requests[0]!.tools.find((t) => t.name === "ToolSearch")!;
    expect(search.description).toContain("mcp__fake__echo");
    expect(names(provider, 1)).toContain("mcp__fake__echo");
    expect(names(provider, 1)).not.toContain("mcp__fake__fail");
    // Ya cargada, deja de figurar como diferida.
    expect(provider.requests[1]!.tools.find((t) => t.name === "ToolSearch")!.description).not.toContain("mcp__fake__echo");
    const res = results(provider);
    expect(res[0]?.content).toContain('"name":"mcp__fake__echo"');
    expect(res[1]).toMatchObject({ content: "echo: hola" });
  });

  it("búsqueda por palabras clave y nombres desconocidos", async () => {
    const { ToolRegistry } = await import("../src/tools/registry.js");
    const { createToolSearchTool } = await import("../src/tools/tool-search.js");
    const { defineTool } = await import("../src/tools/types.js");
    const { z } = await import("zod");
    const mk = (name: string, description: string) =>
      defineTool({ name, description, schema: z.object({}), readOnly: true, permissionTarget: () => ({ kind: "none" }), run: async () => ({ content: "" }) });
    const r = new ToolRegistry().register(mk("mcp__gh__create_issue", "Create a GitHub issue"), mk("mcp__gh__get_issue", "Read an issue"), mk("mcp__db__query", "Run SQL"));
    r.setDeferred(["mcp__gh__create_issue", "mcp__gh__get_issue", "mcp__db__query"]);
    const ts = createToolSearchTool(r);
    const ctx = {} as Parameters<typeof ts.run>[1];
    const out = await ts.run({ query: "issue create" }, ctx);
    expect(out.content.split("\n").slice(2)[0]).toContain("mcp__gh__create_issue");
    expect(r.specs().map((s) => s.name)).toEqual(expect.arrayContaining(["mcp__gh__create_issue", "mcp__gh__get_issue"]));
    expect(r.specs().map((s) => s.name)).not.toContain("mcp__db__query");
    expect(await ts.run({ query: "select:nope" }, ctx)).toMatchObject({ isError: true });
    expect((await ts.run({ query: "zzz" }, ctx)).content).toBe("No matching deferred tools.");
  });

  it("auto: con pocas definiciones no se difiere nada", async () => {
    const { h } = await deferred(() => ({ content: [text("ok")] }), "auto");
    const tools = h.agent.buildRequest().tools.map((t) => t.name);
    expect(tools).toContain("mcp__fake__echo");
    expect(tools).not.toContain("ToolSearch");
  });
});
