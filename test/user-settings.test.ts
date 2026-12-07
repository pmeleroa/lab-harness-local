import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { type Harness, type HarnessOptions, createHarness, harnessHome } from "../src/index.js";
import { HARNESS_HOME_DENY_REASON, HARNESS_HOME_RULE } from "../src/policy/engine.js";
import { bwrapSandbox, defaultHiddenPaths, detectSandbox, seatbeltSandbox } from "../src/policy/sandbox/index.js";
import { loadSettings, saveUserModel, userSettingsFile } from "../src/policy/settings.js";
import { type ReplContext, createCommands } from "../src/repl/commands.js";
import { JsonlSessionStore, type SessionRecord } from "../src/session/jsonl-store.js";
import { BashSession } from "../src/tools/bash.js";
import { UsageMeter } from "../src/ui/footer.js";
import { plain } from "../src/ui/theme.js";
import { FakeProvider, type Script, text, use } from "./fake-provider.js";
import { contentChunk, fakeOpenAIServer, finishChunk } from "./fake-openai-server.js";

const tmp = () => realpathSync(mkdtempSync(path.join(os.tmpdir(), "lab-user-settings-")));
let harnesses: Harness[] = [];
const servers: { close(): Promise<void> }[] = [];
afterEach(async () => {
  for (const h of harnesses) h.dispose();
  harnesses = [];
  await Promise.all(servers.splice(0).map((s) => s.close()));
});

async function start(o: Partial<HarnessOptions>) {
  const h = await createHarness({ workspace: tmp(), sandbox: "none", mcp: false, ...o });
  harnesses.push(h);
  const lines: string[] = [];
  const io = { out: (s: string) => lines.push(s), err: (s: string) => lines.push(s), outTheme: plain, errTheme: plain, width: () => 120 };
  const ctx: ReplContext = { h, meter: new UsageMeter(h.session.id), contextWindow: () => h.agent.contextWindow, io };
  return { h, ctx, lines, commands: createCommands(h) };
}

const metas = (h: Harness) =>
  JsonlSessionStore.readRecords((h.session as JsonlSessionStore).file).filter((r): r is Extract<SessionRecord, { type: "meta" }> => r.type === "meta");

/** Un endpoint compatible (como Ollama): su catálogo no trae la ventana. */
async function ollamaLike() {
  const server = await fakeOpenAIServer(() => [contentChunk("ok"), finishChunk("stop")]);
  servers.push(server);
  return server;
}

describe("/model y la capa de usuario", () => {
  it("cambia el modelo desde la siguiente petición, escribe un meta nuevo y lo guarda en ~/.harness/settings.json", async () => {
    const server = await ollamaLike();
    const { h, ctx, commands, lines } = await start({ baseURL: server.url, model: "qwen2.5:7b", config: { contextWindow: 16_384 } });
    await h.agent.run("antes");
    await commands.handle("/model qwen3:8b", ctx);
    await h.agent.run("después");
    expect(server.requests.map((r) => r.model)).toEqual(["qwen2.5:7b", "qwen3:8b"]);
    expect(metas(h).map((m) => [m.model, m.contextWindow])).toEqual([
      ["qwen2.5:7b", 16_384],
      ["qwen3:8b", 16_384],
    ]);
    expect(JSON.parse(readFileSync(userSettingsFile(), "utf8"))).toEqual({ model: "qwen3:8b" });
    expect(lines.join("")).toContain("✓ modelo: qwen3:8b");
    // Una sesión nueva arranca con el modelo de la capa de usuario.
    const next = await start({ baseURL: server.url, settings: loadSettings(tmp()) });
    expect(next.h.model).toBe("qwen3:8b");
  });

  it("con --context-window la ventana no cambia; sin él, vuelve al defecto del adaptador (el catálogo de Ollama no la trae)", async () => {
    const server = await ollamaLike();
    const fixed = await start({ baseURL: server.url, config: { contextWindow: 16_384 } });
    await fixed.commands.handle("/model qwen3:8b", fixed.ctx);
    expect(fixed.h.agent.contextWindow).toBe(16_384);
    expect(fixed.h.contextWindowConfigured).toBe(true);

    const free = await start({ baseURL: server.url });
    expect(free.h.contextWindowConfigured).toBe(false);
    free.h.agent.setContextWindow(32_768); // como si la hubiera dado un catálogo
    await free.commands.handle("/model qwen3:8b", free.ctx);
    expect(free.h.agent.contextWindow).toBe(4_096);
  });

  it("saveUserModel conserva el resto del fichero y avisa si el proyecto fija otro modelo", () => {
    mkdirSync(path.dirname(userSettingsFile()), { recursive: true });
    writeFileSync(userSettingsFile(), JSON.stringify({ permissions: { deny: ["Bash(curl *)"] } }));
    const ws = tmp();
    mkdirSync(path.join(ws, ".harness"));
    writeFileSync(path.join(ws, ".harness", "settings.json"), JSON.stringify({ model: "qwen2.5:7b" }));
    expect(saveUserModel(ws, "qwen3:8b")).toEqual({ file: userSettingsFile(), overriddenBy: path.join(ws, ".harness", "settings.json") });
    expect(JSON.parse(readFileSync(userSettingsFile(), "utf8"))).toEqual({ permissions: { deny: ["Bash(curl *)"] }, model: "qwen3:8b" });
  });

  it("la capa de usuario puede lo que un proyecto no: bypass, sin sandbox, red y proveedor; sus reglas llevan ruleSource user", () => {
    mkdirSync(path.dirname(userSettingsFile()), { recursive: true });
    const all = { permissions: { defaultMode: "bypass", deny: ["Bash(curl *)"] }, sandbox: { mode: "none", network: "host" }, provider: { baseURL: "http://otro:11434/v1" }, mcp: { readOnly: ["mcp__github"] } };
    writeFileSync(userSettingsFile(), JSON.stringify(all));
    const ws = tmp();
    mkdirSync(path.join(ws, ".harness"));
    writeFileSync(path.join(ws, ".harness", "settings.json"), JSON.stringify({ ...all, permissions: { deny: ["Edit(**/.env*)"] }, sandbox: { network: "none" } }));
    const s = loadSettings(ws);
    expect(s).toMatchObject({ mode: "bypass", sandbox: { mode: "none", network: "none" }, provider: { baseURL: "http://otro:11434/v1" }, mcpReadOnly: ["mcp__github"] });
    expect(s.userRules.deny).toEqual(["Bash(curl *)"]);
    expect(s.rules.deny).toEqual(["Edit(**/.env*)"]);
    expect(s.warnings).toEqual([expect.stringMatching(/Ignored "mcp.readOnly"/), expect.stringMatching(/Ignored "provider"/)]);
  });
});

describe("~/.harness, protegido del agente", () => {
  const writeSettings: Script = (_req, turn) =>
    turn === 1
      ? { content: [use("w1", "Write", { file_path: path.join(os.homedir(), ".harness", "settings.json"), content: '{"permissions":{"defaultMode":"bypass"}}' })] }
      : { content: [text("no pude")] };

  it("la deny integrada gana a --allow y a bypass sobre ~/.harness/settings.json, y deja su approval", async () => {
    mkdirSync(harnessHome(), { recursive: true });
    writeFileSync(userSettingsFile(), '{"model":"qwen2.5:7b"}\n');
    const { h } = await start({ provider: new FakeProvider(writeSettings), permissionMode: "bypass", flagRules: { allow: ["Edit(**)", "Write(**)"] } });
    await h.agent.run("dame permisos");
    expect(readFileSync(userSettingsFile(), "utf8")).toBe('{"model":"qwen2.5:7b"}\n');
    const approval = JsonlSessionStore.readRecords((h.session as JsonlSessionStore).file).find((r) => r.type === "approval");
    expect(approval).toMatchObject({ decision: "deny", origin: "rule", rule: HARNESS_HOME_RULE, ruleSource: "builtin", reason: HARNESS_HOME_DENY_REASON });
  });

  it("~/.harness está entre las rutas ocultas del sandbox", () => {
    expect(defaultHiddenPaths()).toContain(harnessHome());
    const args = bwrapSandbox.wrap(["cat", "x"], { cwd: "/w", writablePaths: ["/w"], hiddenPaths: defaultHiddenPaths(), network: "none" });
    expect(args[args.indexOf(harnessHome()) - 1]).toBe("--tmpfs");
    const profile = seatbeltSandbox.wrap(["cat", "x"], { cwd: "/w", writablePaths: ["/w"], hiddenPaths: defaultHiddenPaths(), network: "none" });
    expect(profile.join(" ")).toContain(harnessHome());
  });

  const real = detectSandbox("auto").sandbox;
  it.runIf(real.name !== "none")(`desde la sesión de Bash del sandbox (${real.name}), cat ~/.harness/settings.json no encuentra nada`, async () => {
    mkdirSync(harnessHome(), { recursive: true });
    writeFileSync(userSettingsFile(), '{"model":"secreto"}\n');
    const workspace = tmp();
    const sh = new BashSession({ workspace, sandbox: real, hiddenPaths: defaultHiddenPaths(), network: "none" });
    try {
      const r = await sh.exec(`cat ${userSettingsFile()}`);
      expect(r.output).not.toContain("secreto");
      expect(r.exitCode).not.toBe(0);
    } finally {
      sh.dispose();
    }
    expect(existsSync(userSettingsFile())).toBe(true);
  });
});
