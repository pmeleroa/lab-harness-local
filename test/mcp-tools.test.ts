import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import { type Harness, createHarness } from "../src/index.js";
import { loadSettings } from "../src/policy/settings.js";
import { mcpResultText, mcpToolName } from "../src/tools/mcp.js";
import { FakeProvider, type Script, text, use } from "./fake-provider.js";

const FIXTURE = fileURLToPath(new URL("./fixtures/mcp-server.mjs", import.meta.url));
const harnesses: Harness[] = [];
afterEach(() => harnesses.splice(0).forEach((h) => h.dispose()));

async function harness(script: Script, permissionMode: "default" | "bypass" | "plan" = "bypass", local?: unknown) {
  const ws = mkdtempSync(path.join(os.tmpdir(), "harness-mcp-tools-"));
  if (local) {
    mkdirSync(path.join(ws, ".harness"), { recursive: true });
    writeFileSync(path.join(ws, ".harness", "settings.local.json"), JSON.stringify(local));
  }
  writeFileSync(path.join(ws, ".mcp.json"), JSON.stringify({ mcpServers: { fake: { command: process.execPath, args: [FIXTURE] } } }));
  const provider = new FakeProvider(script);
  // En el lab, la CLI lee los settings y se los pasa al harness.
  const settings = loadSettings(ws);
  const h = await createHarness({ workspace: ws, sandbox: "none", skills: false, permissionMode, provider, settings, rules: settings.rules });
  harnesses.push(h);
  return { h, provider };
}

/** Los tool_result de la conversación, según la última petición (cada petición lleva la conversación entera). */
const results = (provider: FakeProvider) =>
  provider.requests.at(-1)!.messages.flatMap((m) => m.content).filter((b) => b.type === "tool_result");

describe("tools MCP en el agente", () => {
  it("el modelo las ve con el schema del servidor y las llama", async () => {
    const { h, provider } = await harness((_, turn) =>
      turn === 1 ? { content: [use("t1", "mcp__fake__echo", { text: "hola" }), use("t2", "mcp__fake__fail", {})] } : { content: [text("ok")] },
    );
    // El lab no lo avisa como warning: la cabecera de arranque dice qué servidor, qué comando y con qué sandbox.
    expect(h.mcp.servers()[0]).toMatchObject({ name: "fake", source: "project", sandbox: "none", config: { command: process.execPath, args: [FIXTURE] } });
    await h.agent.run("usa echo");
    const echo = provider.requests[0]!.tools.find((t) => t.name === "mcp__fake__echo");
    expect(echo).toMatchObject({ description: "Devuelve el texto", inputSchema: { type: "object", properties: { text: { type: "string" } }, required: ["text"] } });
    expect(results(provider)).toEqual([
      { type: "tool_result", tool_use_id: "t1", content: "echo: hola" },
      { type: "tool_result", tool_use_id: "t2", content: "boom", is_error: true },
    ]);
  });

  it("un error de transporte vuelve al modelo como tool_result con is_error", async () => {
    const { h, provider } = await harness((_, turn) =>
      turn === 1 ? { content: [use("t1", "mcp__fake__crash", {})] } : turn === 2 ? { content: [use("t2", "mcp__fake__echo", { text: "x" })] } : { content: [text("ok")] },
    );
    await h.agent.run("rompe");
    const [crash, after] = results(provider);
    expect(crash).toMatchObject({ is_error: true, content: expect.stringMatching(/^MCP error \(fake\)/) });
    expect(after).toMatchObject({ is_error: true, content: expect.stringContaining("not connected") });
  });

  it("en plan se deniegan", async () => {
    const { h, provider } = await harness((_, turn) => (turn === 1 ? { content: [use("t1", "mcp__fake__echo", { text: "x" })] } : { content: [text("ok")] }), "plan");
    await h.agent.run("echo");
    expect(results(provider)[0]).toMatchObject({ is_error: true });
  });
});

describe("mcpToolName y mcpResultText", () => {
  it("normaliza y recorta el nombre", () => {
    expect(mcpToolName("gh", "issues.create")).toBe("mcp__gh__issues_create");
    expect(mcpToolName("s", "x".repeat(100))).toHaveLength(64);
  });

  it("describe lo que no es texto", () => {
    expect(
      mcpResultText({
        content: [
          { type: "text", text: "a" },
          { type: "image", mimeType: "image/png", data: "A".repeat(4000) },
          { type: "resource", resource: { uri: "file:///x.md", text: "contenido" } },
          { type: "resource", resource: { uri: "file:///x.bin", mimeType: "application/octet-stream", blob: "AAAA" } },
          { type: "resource_link", uri: "file:///y", name: "y" },
        ],
      }),
    ).toBe('a\n[image image/png, 3 KB: not shown]\ncontenido\n[resource file:///x.bin (application/octet-stream), binary: not shown]\n[resource file:///y "y"]');
    expect(mcpResultText({ content: [], structuredContent: { n: 1 } })).toBe('{\n  "n": 1\n}');
    expect(mcpResultText({ content: [] })).toBe("(no output)");
  });
});

describe("transcripts y replay con tools MCP", () => {
  it("el meta graba servidores y tools; el replay las reconstruye sin conectar", async () => {
    const { JsonlSessionStore } = await import("../src/session/jsonl-store.js");
    const { replaySession } = await import("../src/session/replay.js");
    const { h } = await harness((_, turn) => (turn === 1 ? { content: [use("t1", "mcp__fake__echo", { text: "hola" })] } : { content: [text("ok")] }));
    await h.agent.run("usa echo");
    const file = (h.session as InstanceType<typeof JsonlSessionStore>).file;
    const meta = JsonlSessionStore.readRecords(file).find((r) => r.type === "meta");
    expect(meta?.type === "meta" && meta.mcp?.servers).toEqual([{ name: "fake", status: "connected", transport: "stdio", tools: 8 }]);
    expect(meta?.type === "meta" && meta.mcp?.tools.map((t) => t.name)).toContain("mcp__fake__echo");

    // El servidor deja de existir: el replay no lo necesita.
    writeFileSync(path.join(h.workspace, ".mcp.json"), "{}");
    const report = await replaySession({ workspace: h.workspace, file });
    expect(report.divergence).toBeNull();
    expect(report.toolCalls).toBe(1);
  });

  it("retomar una sesión cuyas tools MCP ya no están avisa", async () => {
    const { h } = await harness((_, turn) => (turn === 1 ? { content: [use("t1", "mcp__fake__echo", { text: "x" })] } : { content: [text("ok")] }));
    await h.agent.run("usa echo");
    const again = await createHarness({ workspace: h.workspace, sandbox: "none", skills: false, mcp: false, continueLatest: true, provider: new FakeProvider(() => ({ content: [text("ok")] })) });
    harnesses.push(again);
    expect(again.warnings).toContain("This session used MCP tools that are not available now: mcp__fake__echo.");
  });
});

/** Tools que vio cada agente: el principal tiene Agent; un subagente, no. */
const toolsSeen = (provider: FakeProvider) => provider.requests.map((r) => r.tools.map((t) => t.name));
const isMain = (req: { tools: { name: string }[] }) => req.tools.some((t) => t.name === "Agent");

describe("list_changed y subagentes", () => {
  it("una tool nueva del servidor aparece en la siguiente petición y queda en el meta", async () => {
    const { h, provider } = await harness((req, turn) =>
      turn === 1 ? { content: [use("t1", "mcp__fake__addtool", { name: "extra" })] } : turn === 2 ? { content: [use("t2", "mcp__fake__extra", {})] } : { content: [text("ok")] },
    );
    const before = h.agent.buildRequest().tools.length;
    await h.agent.run("añade");
    const seen = toolsSeen(provider);
    expect(seen[0]).not.toContain("mcp__fake__extra");
    expect(seen.at(-1)).toContain("mcp__fake__extra");
    expect(h.agent.buildRequest().tools.length).toBe(before + 1);
    expect(results(provider).at(-1)).toMatchObject({ content: "soy extra" });
  });

  it("general recibe todas las MCP; explore (plan) solo las de mcp.readOnly", async () => {
    const { h, provider } = await harness(
      (req, turn) => {
        if (!isMain(req)) return { content: [text("hecho")] };
        if (turn === 1) return { content: [use("a1", "Agent", { description: "g", prompt: "x", subagent_type: "general" })] };
        if (turn === 3) return { content: [use("a2", "Agent", { description: "e", prompt: "y", subagent_type: "explore" })] };
        return { content: [text("ok")] };
      },
      "default",
      { permissions: { allow: ["Agent"] }, mcp: { readOnly: ["mcp__fake__echo"] } },
    );
    await h.agent.run("delega dos veces");
    await h.agent.run("otra");
    const subs = provider.requests.filter((r) => !isMain(r)).map((r) => r.tools.map((t) => t.name).filter((n) => n.startsWith("mcp__")));
    expect(subs[0]).toContain("mcp__fake__fail");
    expect(subs.at(-1)).toEqual(["mcp__fake__echo"]);
  });
});
