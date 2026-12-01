import { renderToString } from "ink";
import { stripVTControlCharacters } from "node:util";
import { describe, expect, it } from "vitest";
import { BackgroundTasks, type StartTask } from "../src/core/background.js";
import type { AgentEvent } from "../src/core/events.js";
import type { ReplContext } from "../src/repl/commands.js";
import type { Block, ToolUseBlock } from "../src/providers/canonical.js";
import { App } from "../src/tui/app.js";
import { PromptHistory, editLine, insert } from "../src/tui/input.js";
import { TuiModel } from "../src/tui/model.js";
import { createTurnRunner } from "../src/tui/run.js";
import { createTheme, plain } from "../src/ui/theme.js";

const usage = { inputTokens: 10, outputTokens: 5, cacheReadTokens: 0, cacheWriteTokens: 0 };
const read: ToolUseBlock = { type: "tool_use", id: "t1", name: "Read", input: { file_path: "src/x.ts" } };
const bash: ToolUseBlock = { type: "tool_use", id: "t2", name: "Bash", input: { command: "npm test" } };
const texts = (m: TuiModel) => m.getSnapshot().history.map((h) => h.text);

describe("TuiModel", () => {
  it("el texto pasa al historial por líneas completas; la línea en curso queda viva", () => {
    const m = new TuiModel({ theme: plain });
    m.onEvent({ t: "text_delta", text: "Hola, " });
    m.onEvent({ t: "text_delta", text: "mundo.\nSegunda" });
    expect(texts(m)).toEqual(["Hola, mundo."]);
    expect(m.getSnapshot().partial).toBe("Segunda");
    m.onEvent({ t: "text_delta", text: " línea\n\nTercera" });
    expect(texts(m)).toEqual(["Hola, mundo.", "Segunda línea\n"]);
    // Cualquier evento que no es texto cierra la línea en curso.
    m.onEvent({ t: "tool_start", call: read });
    expect(texts(m).at(-1)).toBe("Tercera");
    expect(m.getSnapshot().partial).toBe("");
  });

  it("una tool está viva hasta su tool_end, y entonces va al historial con su resultado", () => {
    const m = new TuiModel({ theme: plain, now: () => 1_000 });
    m.onEvent({ t: "tool_start", call: read });
    m.onEvent({ t: "tool_start", call: bash });
    expect(m.getSnapshot().tools.map((x) => x.label)).toEqual(["⏺ Read(src/x.ts)", "⏺ Bash(npm test)"]);
    m.onEvent({ t: "tool_end", call: bash, result: { type: "tool_result", tool_use_id: "t2", content: "ok\n3 passed" }, durationMs: 40 });
    expect(m.getSnapshot().tools.map((x) => x.id)).toEqual(["t1"]);
    expect(texts(m)).toEqual(["\n⏺ Bash(npm test)\n  ⎿ ✓ ok · 40ms"]);
  });

  it("un subagente acumula sus tools y sale al historial entero al terminar", () => {
    const m = new TuiModel({ theme: plain });
    const agent = { id: "a41f02c9", type: "explore" };
    m.onEvent({ t: "subagent_start", id: agent.id, type: agent.type, description: "usos de matchRule", toolUseId: "t9" });
    m.onEvent({ t: "tool_start", call: { type: "tool_use", id: "s1", name: "Grep", input: { pattern: "matchRule" } }, agent });
    const live = m.getSnapshot().subagents[0]!;
    expect(live.last).toBe("  │ explore·a41f02c9 Grep(matchRule)");
    expect(texts(m)).toEqual([]);
    m.onEvent({
      t: "subagent_end",
      id: agent.id,
      type: agent.type,
      toolUseId: "t9",
      reason: "end_turn",
      usage,
      turns: 2,
      toolCalls: 1,
      durationMs: 9_800,
      peakContext: 100,
    });
    expect(m.getSnapshot().subagents).toEqual([]);
    expect(texts(m)[0]).toBe(
      "\n⏺ Agent explore·a41f02c9 · usos de matchRule\n  │ explore·a41f02c9 Grep(matchRule)\n  ⎿ ✓ informe listo explore·a41f02c9 · 2 turnos · 1 tools · 9.8s · ↑ 10 ↓ 5",
    );
  });

  it("run_end vacía la zona viva y añade el pie", () => {
    const m = new TuiModel({ theme: plain, footer: (e: AgentEvent) => (e.t === "run_end" ? "╰─ ✓ end_turn\n" : null) });
    m.onEvent({ t: "tool_start", call: read });
    m.onEvent({ t: "text_delta", text: "a medias" });
    m.onEvent({ t: "run_end", reason: "aborted", usage, turns: 1 });
    expect(m.getSnapshot().tools).toEqual([]);
    expect(texts(m)).toEqual(["a medias", "\n╰─ ✓ end_turn"]);
  });

  it("el permiso queda pendiente hasta que se contesta", async () => {
    const m = new TuiModel({ theme: plain });
    const answer = m.requestApproval({ call: bash, reason: "fuera de las reglas", suggestedRule: "Bash(npm test:*)" });
    expect(m.getSnapshot().approval?.req.call.id).toBe("t2");
    m.answerApproval({ kind: "allow_once" }, "? Bash npm test → sí");
    await expect(answer).resolves.toEqual({ kind: "allow_once" });
    expect(m.getSnapshot().approval).toBeNull();
    expect(texts(m)).toEqual(["? Bash npm test → sí"]);
  });

  it("cola de mensajes en orden", () => {
    const m = new TuiModel({ theme: plain });
    m.enqueue("uno");
    m.enqueue("dos");
    expect(m.dequeue()).toBe("uno");
    expect(m.dequeue()).toBe("dos");
    expect(m.dequeue()).toBeUndefined();
  });
});

describe("edición de línea", () => {
  const key = (k: Partial<Parameters<typeof editLine>[2]> = {}) => ({
    upArrow: false, downArrow: false, leftArrow: false, rightArrow: false, pageDown: false, pageUp: false, home: false, end: false,
    return: false, escape: false, ctrl: false, shift: false, tab: false, backspace: false, delete: false, meta: false,
    super: false, hyper: false, capsLock: false, numLock: false, ...k,
  });

  it("inserta, borra y mueve el cursor", () => {
    let s = insert({ value: "", cursor: 0 }, "hola mundo");
    s = editLine(s, "", key({ leftArrow: true, meta: true }))!;
    expect(s.cursor).toBe(5);
    s = editLine(s, "X", key())!;
    expect(s).toEqual({ value: "hola Xmundo", cursor: 6 });
    s = editLine(s, "", key({ backspace: true }))!;
    expect(s.value).toBe("hola mundo");
    s = editLine(s, "w", key({ ctrl: true }))!;
    expect(s).toEqual({ value: "mundo", cursor: 0 });
    s = editLine(s, "e", key({ ctrl: true }))!;
    expect(s.cursor).toBe(5);
    expect(editLine(s, "", key({ return: true }))).toBeNull();
  });

  it("historial de prompts conserva el borrador", () => {
    const h = new PromptHistory();
    h.push("uno");
    h.push("dos");
    expect(h.prev("borrador")).toBe("dos");
    expect(h.prev("dos")).toBe("uno");
    expect(h.prev("uno")).toBeNull();
    expect(h.next()).toBe("dos");
    expect(h.next()).toBe("borrador");
    expect(h.next()).toBeNull();
  });
});

describe("App", () => {
  const props = (m: TuiModel) => ({
    model: m,
    commands: [{ name: "/mode", description: "modo" }],
    theme: createTheme(false),
    status: () => "modo default",
    onSubmit: () => undefined,
    onInterrupt: () => undefined,
    onExit: () => undefined,
  });

  it("historial arriba; tools en marcha, input y estado debajo", () => {
    const m = new TuiModel({ theme: plain, now: () => Date.now() });
    m.print("banner");
    m.setBusy(true);
    m.onEvent({ t: "tool_start", call: bash });
    const out = stripVTControlCharacters(renderToString(<App {...props(m)} />, { columns: 80 }));
    expect(out.indexOf("banner")).toBeLessThan(out.indexOf("Bash(npm test)"));
    expect(out).toContain("escribe para encolar un mensaje");
    expect(out).toContain("modo default");
  });

  it("con un permiso pendiente, el input deja sitio a las opciones", () => {
    const m = new TuiModel({ theme: plain });
    void m.requestApproval({ call: bash, reason: "fuera de las reglas", suggestedRule: "Bash(npm test:*)" });
    const out = stripVTControlCharacters(renderToString(<App {...props(m)} />, { columns: 80 }));
    expect(out).toContain("? Bash npm test");
    expect(out).toContain("› Sí, esta vez [y]");
    expect(out).toContain("Siempre: Bash(npm test:*) [a]");
    expect(out).not.toContain("escribe un mensaje");
  });

  it("con un selector abierto, lista las opciones con la actual marcada y la ventana recortada", () => {
    const m = new TuiModel({ theme: plain });
    const options = Array.from({ length: 12 }, (_, i) => ({ value: `m${i + 1}`, label: `m${i + 1}`, description: `desc ${i + 1}` }));
    void m.requestSelect({ title: "Elige modelo", hint: "pista", options, current: "m2" });
    const out = stripVTControlCharacters(renderToString(<App {...props(m)} />, { columns: 80 }));
    expect(out).toContain("Elige modelo");
    expect(out).toMatch(/❯ 2\.\s+m2 ✔\s+desc 2/);
    expect(out).toContain("… +4 más");
    expect(out).not.toContain("escribe un mensaje");
  });
});

describe("turnos automáticos con avisos de tareas", () => {
  const ok = (summary: string): StartTask => ({ kind: "shell", description: "npm test", run: async () => ({ status: "completed", summary, exitCode: 0 }) });
  const tick = () => new Promise((r) => setImmediate(r));

  /** Runner con un `run` falso que, como el loop de verdad, se lleva los avisos pendientes en cada llamada. */
  function setup(o: { runMs?: number } = {}) {
    const model = new TuiModel({ theme: plain });
    const tasks = new BackgroundTasks();
    const prompts: (string | Block[])[] = [];
    let release: (() => void) | undefined;
    const run = async (p: string | Block[]) => {
      prompts.push(p);
      tasks.drain();
      if (o.runMs) await new Promise<void>((r) => (release = r));
      return { reason: "end_turn" as const, text: "", usage, turns: 1, toolCalls: 0, peakContext: 0 };
    };
    const commands = { list: [], builtins: [], refreshSessions() {}, expandSkill: () => null, expandMcpPrompt: async () => null, handle: async (line: string) => ({ kind: "run" as const, prompt: line }) };
    const turns = createTurnRunner({ model, commands, ctx: {} as ReplContext, theme: plain, run, interrupt() {}, tasks }, () => {});
    return { model, tasks, prompts, turns, finishRun: () => release?.() };
  }

  it("con el agente parado y el input vacío, un aviso lanza un turno con él como prompt", async () => {
    const { model, tasks, prompts, turns } = setup();
    tasks.start(ok("12 passed"));
    await tasks.nextNotification();
    await tick();
    expect(prompts).toHaveLength(1);
    const blocks = prompts[0] as Block[];
    expect(blocks.map((b) => b.type)).toEqual(["text"]);
    expect((blocks[0] as { text: string }).text).toContain("12 passed");
    expect(texts(model).join("\n")).toMatch(/● shell·[0-9a-f]{8} terminó \(exit 0\) npm test/);
    turns.close();
  });

  it("con texto a medias espera, y el aviso va con el mensaje que envíes", async () => {
    const { model, tasks, prompts, turns } = setup();
    model.setDrafting(true);
    tasks.start(ok("12 passed"));
    await tasks.nextNotification();
    await tick();
    expect(prompts).toEqual([]);

    // Al enviar, la vista vacía el input y llama a onSubmit en el mismo tick.
    model.setDrafting(false);
    turns.onSubmit("y ahora qué");
    await tick();
    await tick();
    expect(prompts).toEqual(["y ahora qué"]);
    expect(tasks.pending).toBe(0);
    turns.close();
  });

  it("si borras el borrador sin enviarlo, el turno sale entonces", async () => {
    const { model, tasks, prompts, turns } = setup();
    model.setDrafting(true);
    tasks.start(ok("fin"));
    await tasks.nextNotification();
    model.setDrafting(false);
    await tick();
    expect(prompts).toHaveLength(1);
    expect(typeof prompts[0]).not.toBe("string");
    turns.close();
  });

  it("con un turno en marcha no lanza otro: el aviso lo recoge ese turno", async () => {
    const { tasks, prompts, turns, finishRun } = setup({ runMs: 1 });
    turns.onSubmit("hola");
    await tick();
    tasks.start(ok("fin"));
    await tasks.nextNotification();
    await tick();
    expect(prompts).toEqual(["hola"]);
    finishRun();
    await tick();
    // El run falso solo vacía la bandeja al empezar: lo que llegó después lanza un turno al acabar.
    expect(prompts).toHaveLength(2);
    turns.close();
  });

  it("después de close no lanza nada", async () => {
    const { tasks, prompts, turns } = setup();
    turns.close();
    tasks.start(ok("fin"));
    await tasks.nextNotification();
    await tick();
    expect(prompts).toEqual([]);
  });
});

describe("tareas en segundo plano en la TUI", () => {
  const props = (m: TuiModel) => ({
    model: m,
    commands: [],
    theme: createTheme(false),
    status: () => "estado",
    onSubmit: () => undefined,
    onInterrupt: () => undefined,
    onExit: () => undefined,
  });
  const start = (id: string, description = "npm run dev"): AgentEvent => ({ t: "task_start", id, kind: "shell", description });

  it("task_start entra en la zona viva, sobrevive a run_end y task_end la quita, sin tocar el historial", () => {
    const m = new TuiModel({ theme: plain });
    m.onEvent({ t: "text_delta", text: "a medias" });
    m.onEvent(start("aaaa1111"));
    expect(m.getSnapshot().partial).toBe("a medias");
    expect(m.getSnapshot().tasks.map((x) => x.label)).toEqual(["shell·aaaa1111 npm run dev"]);
    m.onEvent({ t: "run_end", reason: "end_turn", usage, turns: 1 });
    expect(m.getSnapshot().tasks).toHaveLength(1);
    const before = texts(m).length;
    m.onEvent({ t: "task_end", id: "aaaa1111", kind: "shell", status: "completed", durationMs: 10, summary: "", exitCode: 0 });
    expect(m.getSnapshot().tasks).toEqual([]);
    expect(texts(m)).toHaveLength(before);
  });

  it("se ven también con el agente parado, y como mucho cuatro", () => {
    const m = new TuiModel({ theme: plain });
    for (let i = 1; i <= 6; i++) m.onEvent(start(`0000000${i}`, `tarea ${i}`));
    const out = stripVTControlCharacters(renderToString(<App {...props(m)} />, { columns: 80 }));
    expect(out).toContain("◦ shell·00000001 tarea 1");
    expect(out).toContain("◦ shell·00000004 tarea 4");
    expect(out).not.toContain("tarea 5");
    expect(out).toContain("+2 más · /tasks");
  });

  it("un aviso quiet (un /stop) no lanza turno", async () => {
    const model = new TuiModel({ theme: plain });
    const tasks = new BackgroundTasks();
    const prompts: unknown[] = [];
    const commands = { list: [], builtins: [], refreshSessions() {}, expandSkill: () => null, expandMcpPrompt: async () => null, handle: async (line: string) => ({ kind: "run" as const, prompt: line }) };
    const run = async (p: string | Block[]) => {
      prompts.push(p);
      return { reason: "end_turn" as const, text: "", usage, turns: 1, toolCalls: 0, peakContext: 0 };
    };
    const turns = createTurnRunner({ model, commands, ctx: {} as ReplContext, theme: plain, run, interrupt() {}, tasks }, () => {});
    const t = tasks.start({ kind: "shell", description: "x", run: (signal) => new Promise((r) => signal.addEventListener("abort", () => r({ status: "completed", summary: "" }))) });
    await tasks.kill(t.id, { reason: "Stopped by the user.", quiet: true });
    await new Promise((r) => setImmediate(r));
    expect(prompts).toEqual([]);
    expect(tasks.pending).toBe(1);
    expect(tasks.wakeups).toBe(0);
    turns.close();
  });
});

describe("subagentes en segundo plano en la TUI", () => {
  it("una línea al arrancar; ni zona viva ni sus tools en el historial", () => {
    const m = new TuiModel({ theme: plain });
    m.setBusy(true);
    m.onEvent({ t: "subagent_start", id: "abcd1234", type: "explore", description: "busca el loop", toolUseId: "p1", background: true });
    const agent = { id: "abcd1234", type: "explore", background: true };
    m.onEvent({ t: "tool_start", call: read, agent });
    m.onEvent({ t: "tool_end", call: read, result: { type: "tool_result", tool_use_id: "t1", content: "x" }, durationMs: 5, agent });
    m.onEvent({ t: "subagent_end", id: "abcd1234", type: "explore", toolUseId: "p1", reason: "end_turn", usage, turns: 1, toolCalls: 1, durationMs: 10, peakContext: 100, background: true });
    expect(m.getSnapshot().subagents).toEqual([]);
    expect(texts(m).join("\n").trim()).toBe("◦ agent·abcd1234 explore busca el loop · en segundo plano");
  });
});
