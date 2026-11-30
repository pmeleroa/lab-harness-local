import { mkdtempSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import type { Approver } from "../src/core/loop.js";
import { type Harness, type HarnessOptions, createHarness } from "../src/index.js";
import { type ReplContext, createCommands } from "../src/repl/commands.js";
import { JsonlSessionStore, type SessionRecord, isUserPrompt } from "../src/session/jsonl-store.js";
import { TuiModel } from "../src/tui/model.js";
import { createTurnRunner } from "../src/tui/run.js";
import { UsageMeter } from "../src/ui/footer.js";
import { plain } from "../src/ui/theme.js";
import { FakeProvider, type Script, text, use } from "./fake-provider.js";

const tmp = () => realpathSync(mkdtempSync(path.join(os.tmpdir(), "lab-interface-")));
let harnesses: Harness[] = [];
afterEach(() => {
  for (const h of harnesses) h.dispose();
  harnesses = [];
});

async function start(script: Script, o: Partial<HarnessOptions> = {}) {
  const provider = new FakeProvider(script);
  const h = await createHarness({ workspace: o.workspace ?? tmp(), sandbox: "none", mcp: false, ...o, provider });
  harnesses.push(h);
  const lines: string[] = [];
  const io = { out: (s: string) => lines.push(s), err: (s: string) => lines.push(s), outTheme: plain, errTheme: plain, width: () => 120 };
  const ctx: ReplContext = { h, meter: new UsageMeter(h.session.id), contextWindow: () => h.agent.contextWindow, io };
  return { h, provider, ctx, lines, commands: createCommands(h) };
}

const fileOf = (h: Harness) => (h.session as JsonlSessionStore).file;
const records = (file: string): SessionRecord[] => JsonlSessionStore.readRecords(file);

async function waitFor(cond: () => boolean, ms = 3_000) {
  const t0 = Date.now();
  while (!cond()) {
    if (Date.now() - t0 > ms) throw new Error("timeout");
    await new Promise((r) => setTimeout(r, 10));
  }
}

describe("la TUI sobre el harness", () => {
  it("es un consumidor más del bus y pone su propio aprobador: la pregunta sale en la TUI y la respuesta va al registro", async () => {
    // El aprobador real se decide al montar la interfaz, como en la CLI.
    let approve: Approver = async () => ({ kind: "unattended" });
    const { h, ctx, commands } = await start(
      (_req, turn) => (turn === 1 ? { content: [use("w1", "Write", { file_path: "nuevo.txt", content: "hola\n" })] } : { content: [text("Hecho: nuevo.txt.\n")] }),
      { approver: (req) => approve(req) },
    );
    const model = new TuiModel({ theme: plain });
    h.bus.on(model.onEvent);
    approve = model.requestApproval;
    const turns = createTurnRunner({ model, commands, ctx, theme: plain, run: (p) => h.agent.run(p), interrupt: () => {}, tasks: h.tasks }, () => {});

    turns.onSubmit("crea nuevo.txt");
    await waitFor(() => model.getSnapshot().approval !== null);
    expect(model.getSnapshot().approval!.req.call.name).toBe("Write");
    expect(model.getSnapshot().state).toBe("awaiting_permission");
    model.answerApproval({ kind: "allow_once" }, "? Write nuevo.txt → sí");
    await waitFor(() => !model.getSnapshot().busy);
    turns.close();

    const history = model.getSnapshot().history.map((x) => x.text).join("\n");
    expect(history).toContain("❯ crea nuevo.txt");
    expect(history).toContain("? Write nuevo.txt → sí");
    expect(history).toContain("Hecho: nuevo.txt.");
    expect(readFileSync(path.join(h.workspace, "nuevo.txt"), "utf8")).toBe("hola\n");
    expect(records(fileOf(h)).find((r) => r.type === "approval")).toMatchObject({ tool: "Write", origin: "user", answer: "once" });
  });

  it("los comandos de barra no son prompts: /mode cambia el modo sin llamar al modelo", async () => {
    const { h, provider, ctx, commands, lines } = await start(() => ({ content: [text("no debería llamarse")] }));
    expect(await commands.handle("/mode plan", ctx)).toEqual({ kind: "done" });
    expect(h.policy.mode).toBe("plan");
    expect(lines.join("")).toContain("modo: plan");
    expect(provider.requests).toHaveLength(0);
    // El menú de / es el índice de la serie: cada parte, un comando.
    expect(commands.builtins).toEqual(
      expect.arrayContaining(["/context", "/compact", "/clear", "/mode", "/tasks", "/stop", "/skills", "/mcp", "/agents", "/sessions", "/resume", "/fork", "/model", "/models"]),
    );
  });
});

describe("lo que la parte 8 dejó para la interfaz", () => {
  it("una tarea terminada se restaura al retomar y sale en /tasks, como terminada", async () => {
    const script: Script = (_req, turn) =>
      turn === 1 ? { content: [use("b1", "Bash", { command: "echo listo", description: "un eco largo", run_in_background: true })] } : { content: [text("lanzado")] };
    const first = await start(script);
    await first.h.agent.run("lanza un eco en segundo plano");
    await waitFor(() => first.h.tasks.list().every((t) => t.status !== "running"));
    const [task] = first.h.tasks.list();
    expect(task).toMatchObject({ kind: "shell", status: "completed" });
    first.h.dispose();

    // Otro proceso, la misma sesión: la tarea ya no corre, pero /tasks la enseña.
    const again = await start(() => ({ content: [text("ok")] }), { workspace: first.h.workspace, continueLatest: true });
    expect(again.h.tasks.list()).toEqual([expect.objectContaining({ id: task!.id, status: "completed", description: "un eco largo" })]);
    await again.commands.handle("/tasks", again.ctx);
    expect(again.lines.join("")).toMatch(new RegExp(`${task!.id}[\\s\\S]*un eco largo`));

    // Y desde una sesión nueva, con /resume.
    const live = await start(() => ({ content: [text("ok")] }), { workspace: first.h.workspace });
    expect(live.h.tasks.list()).toEqual([]);
    await live.commands.handle(`/resume ${first.h.session.id.slice(0, 8)}`, live.ctx);
    expect(live.h.session.id).toBe(first.h.session.id);
    expect(live.h.tasks.list().map((t) => t.id)).toEqual([task!.id]);
  });

  it("/fork 1 deja la copia sin el último prompt, sigue en ella, y la original no cambia", async () => {
    const { h, ctx, commands, lines } = await start((req) => ({ content: [text(`respuesta ${req.messages.length}`)] }));
    await h.agent.run("primero");
    await h.agent.run("segundo");
    const original = fileOf(h);
    const before = readFileSync(original, "utf8");

    await commands.handle("/fork 1", ctx);
    const copy = fileOf(h);
    expect(copy).not.toBe(original);
    expect(readFileSync(original, "utf8")).toBe(before);
    const prompts = (file: string) => records(file).filter(isUserPrompt).map((r) => (r.type === "message" && r.message.content[0]?.type === "text" ? r.message.content[0].text : ""));
    expect(prompts(original)).toEqual(["primero", "segundo"]);
    expect(prompts(copy)).toEqual(["primero"]);
    expect(records(copy)[0]).toMatchObject({ type: "meta", forkedFrom: { sessionId: path.basename(original, ".jsonl") } });
    expect(h.agent.messages.map((m) => m.role)).toEqual(["user", "assistant"]);
    expect(lines.join("")).toMatch(/fork de [0-9a-f]{8}/);
  });

  it("/clear empieza una sesión nueva y deja la anterior retomable", async () => {
    const { h, ctx, commands, lines } = await start(() => ({ content: [text("ok")] }));
    await h.agent.run("algo");
    const previous = h.session.id;
    await commands.handle("/clear", ctx);
    expect(h.session.id).not.toBe(previous);
    expect(h.agent.messages).toEqual([]);
    expect(lines.join("")).toContain(`/resume ${previous.slice(0, 8)}`);
  });
});

describe("lo que no llega a ejecutarse, en la TUI", () => {
  const call = { type: "tool_use" as const, id: "c1", name: "Bash", input: { command: 'git commit -m "x"' } };
  const history = (m: TuiModel) => m.getSnapshot().history.map((x) => x.text).join("\n");

  it("una llamada que bloquea un hook sale con su cabecera y el motivo entero", () => {
    const m = new TuiModel({ theme: plain });
    const message = "Blocked by PreToolUse hook (node check.mjs): Commit bloqueado por la convención del proyecto: «x» no empieza por un tipo válido.\n";
    m.onEvent({ t: "hook_blocked", call, message });
    expect(history(m)).toContain('git commit -m "x"');
    expect(history(m)).toContain("✗ bloqueado por un hook: Blocked by PreToolUse hook (node check.mjs): Commit bloqueado por la convención del proyecto: «x» no empieza por un tipo válido.");
  });

  it("una denegación de una regla, del modo o sin nadie que conteste sale con su motivo; la del usuario no se repite", () => {
    const m = new TuiModel({ theme: plain });
    m.onEvent({ t: "permission_decision", call, decision: "deny", source: "policy", reason: "denied by rule Bash(git commit *): git commit" });
    m.onEvent({ t: "permission_decision", call: { ...call, id: "c2" }, decision: "deny", source: "unattended", reason: "run: git commit" });
    m.onEvent({ t: "permission_decision", call: { ...call, id: "c3" }, decision: "deny", source: "user", reason: "run: git commit" });
    expect(history(m)).toContain("✗ denegado: denied by rule Bash(git commit *): git commit");
    expect(history(m)).toContain("✗ denegado: run: git commit");
    expect(history(m).match(/✗ denegado/g)).toHaveLength(2);
  });
});
