import { spawn } from "node:child_process";
import { mkdtempSync, readdirSync, realpathSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import { JsonlSessionStore, type SessionRecord, sessionsDirOf } from "../src/session/jsonl-store.js";
import { type ServerScript, contentChunk, fakeOpenAIServer, finishChunk, toolCallChunk } from "./fake-openai-server.js";

const ROOT = fileURLToPath(new URL("..", import.meta.url));
const CLI = path.join(ROOT, "src", "cli.ts");
const tmp = () => realpathSync(mkdtempSync(path.join(os.tmpdir(), "lab-headless-")));
const servers: { close(): Promise<void> }[] = [];
afterEach(async () => {
  await Promise.all(servers.splice(0).map((s) => s.close()));
});

/** La CLI como proceso, sin terminal: stdin es una tubería. */
function runCli(args: string[], input = ""): Promise<{ code: number | null; stdout: string; stderr: string }> {
  return new Promise((resolve) => {
    const child = spawn(process.execPath, ["--import", "tsx", CLI, ...args], { cwd: ROOT, env: { ...process.env, NO_COLOR: "1" } });
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (c) => (stdout += c));
    child.stderr.on("data", (c) => (stderr += c));
    child.on("close", (code) => resolve({ code, stdout, stderr }));
    child.stdin.end(input);
  });
}

async function server(script: ServerScript) {
  const s = await fakeOpenAIServer(script);
  servers.push(s);
  return s;
}

/** El transcript (único) de la sesión de ese workspace. */
function transcript(ws: string): SessionRecord[] {
  const dir = sessionsDirOf(ws);
  const [file] = readdirSync(dir).filter((f) => f.endsWith(".jsonl"));
  return JsonlSessionStore.readRecords(path.join(dir, file!));
}

/** Primero pide escribir un fichero (pregunta en `default`); después contesta con texto. */
const writeThenAnswer: ServerScript = (n) =>
  n === 1
    ? [toolCallChunk("w1", "Write", { file_path: "envio.txt", content: "4,95\n" }), finishChunk("tool_calls")]
    : [contentChunk("No he podido escribir envio.txt: necesitaba permiso."), finishChunk("stop")];

const base = (ws: string, url: string) => ["-w", ws, "--base-url", url, "--sandbox", "none", "--context-window", "8192"];

describe("sin terminal", () => {
  it("una pregunta que nadie contesta se registra como unattended, sin answer, y no como del usuario", async () => {
    const s = await server(writeThenAnswer);
    const ws = tmp();
    const r = await runCli([...base(ws, s.url), "-p", "Escribe envio.txt con 4,95"]);
    expect(r.code, r.stderr).toBe(0);
    const approvals = transcript(ws).filter((x) => x.type === "approval");
    expect(approvals).toEqual([expect.objectContaining({ tool: "Write", decision: "deny", origin: "unattended", reason: expect.stringMatching(/^write /) })]);
    expect(approvals.some((a) => a.type === "approval" && a.origin === "user")).toBe(false);
    expect(approvals[0]).not.toHaveProperty("answer");
    expect(r.stderr).toMatch(/x Write denegado: write .* \(sin terminal para preguntar\)/);
  });

  it("el modelo sabe que no hay nadie que apruebe, que no lo reintente y que informe de lo que necesitaba permiso", async () => {
    const s = await server(writeThenAnswer);
    const r = await runCli([...base(tmp(), s.url), "Escribe envio.txt con 4,95"]);
    expect(r.code, r.stderr).toBe(0);
    const tool = (s.requests[1]!.messages as { role: string; content: string }[]).find((m) => m.role === "tool")!;
    expect(tool.content).toContain("no one is available to approve it");
    expect(tool.content).toContain("Do not retry it with another tool");
    expect(tool.content).toContain("say what needed permission");
    expect(tool.content).not.toMatch(/user denied/i);
  });

  it("el prompt llega también por stdin", async () => {
    const s = await server(() => [contentChunk("hola"), finishChunk("stop")]);
    const r = await runCli(base(tmp(), s.url), "di hola\n");
    expect(r.code, r.stderr).toBe(0);
    expect(r.stdout.trim()).toBe("hola");
    expect((s.requests[0]!.messages as { role: string; content: string }[]).at(-1)).toMatchObject({ role: "user", content: "di hola" });
  });

  it("--output-format stream-json: una línea JSON por evento del bus en stdout", async () => {
    const s = await server(writeThenAnswer);
    const r = await runCli([...base(tmp(), s.url), "--output-format", "stream-json", "-p", "Escribe envio.txt"]);
    expect(r.code, r.stderr).toBe(0);
    const events = r.stdout.trimEnd().split("\n").map((l) => JSON.parse(l) as { t: string; [k: string]: unknown });
    expect(events.every((e) => typeof e.t === "string")).toBe(true);
    const kinds = events.map((e) => e.t);
    expect(kinds).toContain("permission_request");
    expect(events.find((e) => e.t === "permission_decision")).toMatchObject({ decision: "deny", source: "unattended" });
    expect(kinds.filter((t) => t === "turn_end")).toHaveLength(2);
    expect(events.at(-1)).toMatchObject({ t: "run_end", reason: "end_turn" });
    // La respuesta llega troceada en text_delta, no como texto suelto.
    expect(events.filter((e) => e.t === "text_delta").map((e) => e.text).join("")).toBe("No he podido escribir envio.txt: necesitaba permiso.");
  });

  it("sale con 0 si acaba en end_turn y con 1 si no; con 2, por argumentos inválidos", async () => {
    const ok = await server(() => [contentChunk("ok"), finishChunk("stop")]);
    expect((await runCli([...base(tmp(), ok.url), "-p", "x"])).code).toBe(0);
    const cut = await server(() => [contentChunk("a medias"), finishChunk("length")]);
    const r = await runCli([...base(tmp(), cut.url), "-p", "x"]);
    expect(r.code).toBe(1);
    expect(r.stderr).toContain("[max_tokens]");
    expect((await runCli(["--permission-mode", "yolo", "-p", "x"])).code).toBe(2);
    expect((await runCli(["--output-format", "stream-json"], "")).code).toBe(2);
  });

  it("reglas --allow: lo que tiene que pasar pasa sin preguntar, y el approval dice que lo decidió una regla del flag", async () => {
    const s = await server(writeThenAnswer);
    const ws = tmp();
    writeFileSync(path.join(ws, "README.md"), "tienda\n");
    const r = await runCli([...base(ws, s.url), "--allow", "Write(envio.txt)", "-p", "Escribe envio.txt"]);
    expect(r.code, r.stderr).toBe(0);
    expect(transcript(ws).find((x) => x.type === "approval")).toMatchObject({ decision: "allow", origin: "rule", rule: "Write(envio.txt)", ruleSource: "flag" });
  });
});
