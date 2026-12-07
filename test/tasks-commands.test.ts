import { mkdtempSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import type { StartTask, TaskInfo } from "../src/core/background.js";
import { type Harness, createHarness } from "../src/index.js";
import { type ReplContext, createCommands } from "../src/repl/commands.js";
import { MemorySessionStore } from "../src/session/jsonl-store.js";
import { UsageMeter } from "../src/ui/footer.js";
import { formatTasks } from "../src/ui/tasks.js";
import { plain } from "../src/ui/theme.js";
import { FakeProvider, text } from "./fake-provider.js";

let harnesses: Harness[] = [];
afterEach(() => {
  for (const h of harnesses) h.dispose();
  harnesses = [];
});

async function setup() {
  const provider = new FakeProvider(() => ({ content: [text("ok")] }));
  const h = await createHarness({ workspace: mkdtempSync(path.join(os.tmpdir(), "tasks-cmd-")), sandbox: "none", session: new MemorySessionStore(), provider, skills: false });
  harnesses.push(h);
  const lines: string[] = [];
  const io = { out: (s: string) => lines.push(s), err: (s: string) => lines.push(s), outTheme: plain, errTheme: plain, width: () => 100 };
  const ctx: ReplContext = { h, meter: new UsageMeter(h.session.id), contextWindow: () => h.agent.contextWindow, io };
  return { h, ctx, lines, commands: createCommands(h) };
}

/** Tarea que solo termina al abortarla. */
const forever = (description: string): StartTask => ({
  kind: "shell",
  description,
  run: (signal) => new Promise((r) => signal.addEventListener("abort", () => r({ status: "completed", summary: "" }), { once: true })),
});

describe("formatTasks", () => {
  const base = { kind: "shell" as const, startedAt: 0 };
  it("en marcha primero, con estado, exit code y duración", () => {
    const tasks: TaskInfo[] = [
      { ...base, id: "aaaa0001", description: "npm test", status: "completed", endedAt: 2_000, exitCode: 0 },
      { ...base, id: "aaaa0002", description: "npm run dev", status: "running" },
      { ...base, id: "aaaa0003", description: "build", status: "failed", endedAt: 500, exitCode: 2 },
    ];
    const out = formatTasks(tasks, { now: 61_000 });
    const rows = out.split("\n").filter((l) => l.includes("shell·"));
    expect(rows[0]).toMatch(/◦ shell·aaaa0002\s+en marcha 1m 01s\s+npm run dev/);
    expect(rows[1]).toMatch(/✓ shell·aaaa0001\s+terminó exit 0 2\.0s\s+npm test/);
    expect(rows[2]).toMatch(/✗ shell·aaaa0003\s+falló exit 2 500ms\s+build/);
    expect(out).toContain("1 en marcha · /stop <id> para pararla");
  });

  it("sin tareas lo dice", () => {
    expect(formatTasks([])).toContain("No hay tareas en segundo plano");
  });
});

describe("/tasks y /stop", () => {
  it("/tasks lista las de la sesión", async () => {
    const { h, ctx, lines, commands } = await setup();
    const t = h.tasks.start(forever("npm run dev"));
    await commands.handle("/tasks", ctx);
    expect(lines.join("")).toContain(`shell·${t.id}`);
  });

  it("/stop para la tarea; el aviso queda para el modelo pero sin lanzar turno", async () => {
    const { h, ctx, lines, commands } = await setup();
    const t = h.tasks.start(forever("npm run dev"));
    await commands.handle(`/stop shell·${t.id}`, ctx);
    expect(h.tasks.get(t.id)?.status).toBe("killed");
    expect(lines.join("")).toContain(`shell·${t.id} parada`);
    expect(h.tasks.pending).toBe(1);
    expect(h.tasks.wakeups).toBe(0);

    await h.agent.run("sigue");
    const notice = h.agent.messages[0]!.content.find((b) => b.type === "text" && b.text.startsWith("<background-notification"));
    expect(notice).toBeDefined();
    expect((notice as { text: string }).text).toContain("Stopped by the user.");
  });

  it("/stop sin id, con uno desconocido o ya terminado avisa sin romper nada", async () => {
    const { h, ctx, lines, commands } = await setup();
    await commands.handle("/stop", ctx);
    expect(lines.join("")).toContain("Uso: /stop <id>");
    await commands.handle("/stop nope", ctx);
    expect(lines.join("")).toContain("no hay ninguna tarea nope");
    const t = h.tasks.start(forever("x"));
    await h.tasks.kill(t.id);
    await commands.handle(`/stop ${t.id}`, ctx);
    expect(lines.join("")).toContain(`shell·${t.id} ya había terminado`);
  });

  it("el menú de /stop ofrece las que siguen en marcha", async () => {
    const { h, commands } = await setup();
    const t = h.tasks.start(forever("npm run dev"));
    const stop = commands.list.find((c) => c.name === "/stop")!;
    const values = typeof stop.values === "function" ? stop.values() : stop.values;
    expect(values).toEqual({ [t.id]: "shell · npm run dev" });
  });
});
