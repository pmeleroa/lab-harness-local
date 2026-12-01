import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { defaultContextPolicy } from "../src/context/manager.js";
import type { AgentEvent } from "../src/core/events.js";
import type { RunResult } from "../src/core/loop.js";
import { type Message, type ToolUseBlock, addUsage, emptyUsage } from "../src/providers/canonical.js";
import { loadEnvFile } from "../src/env.js";
import { createHarness } from "../src/index.js";
import { MemorySessionStore } from "../src/session/jsonl-store.js";
import { type EvalTask, backgroundUse, mcpUse, tasks } from "./tasks.js";

/**
 * Corre las evals contra el modelo configurado (settings, HARNESS_MODEL o --model), cada tarea en un
 * workspace temporal y en modo bypass. Uso: npm run evals -- [filtro] [--model m] [--repeat n] [--transcripts]
 * Deja un JSON por ejecución en evals/results/.
 */

// Cada tarea corre en un workspace temporal sin .env: el del directorio desde el que se lanzan (como la CLI, el entorno gana).
loadEnvFile(process.cwd());

interface Outcome {
  task: string;
  attempt: number;
  pass: boolean;
  failure?: string;
  reason: string;
  turns: number;
  toolCalls: number;
  inputTokens: number;
  outputTokens: number;
  peakContext: number;
  cleared: number;
  compacted: number;
  durationMs: number;
  /** Runs de followUp tras el primero (headless con subagentes en segundo plano). */
  rounds: number;
  /** Cada subagente que corrió: tipo, si fue en segundo plano, cuántas tools usó y cómo acabó. */
  subagents: { type: string; background: boolean; toolCalls: number; reason: string }[];
  /** Comandos con run_in_background, con & o nohup, llamadas a BashOutput y avisos de tareas que recibió el modelo. */
  background: ReturnType<typeof backgroundUse> & { notices: number };
  /** Llamadas a tools MCP del principal, por tool. */
  mcp: Record<string, number>;
  /** Los comandos que lanzó en segundo plano, para ver qué hizo cuando algo no cuadra. */
  backgroundCommands: string[];
}

const args = process.argv.slice(2);
const flag = (name: string) => {
  const i = args.indexOf(name);
  return i >= 0 ? args.splice(i, 2)[1] : undefined;
};
const model = flag("--model");
const repeat = Number(flag("--repeat") ?? 1);
/** Guarda la conversación del principal de cada ejecución junto a los resultados, para ver qué hizo. */
const keepTranscripts = args.includes("--transcripts") && !!args.splice(args.indexOf("--transcripts"), 1);
const resultsDir = path.join(import.meta.dirname, "results");
const stamp = new Date().toISOString().replace(/[:.]/g, "-");
const filter = args[0];

/** Turnos, tools, tokens y pico de varios runs seguidos (el primero y las rondas de followUp). */
function sumRuns(runs: RunResult[]): Pick<RunResult, "turns" | "toolCalls" | "usage" | "peakContext"> {
  return {
    turns: runs.reduce((n, x) => n + x.turns, 0),
    toolCalls: runs.reduce((n, x) => n + x.toolCalls, 0),
    usage: runs.reduce((u, x) => addUsage(u, x.usage), emptyUsage()),
    peakContext: Math.max(...runs.map((x) => x.peakContext)),
  };
}

const countNotices = (messages: Message[]) =>
  messages.flatMap((m) => m.content).filter((b) => b.type === "text" && b.text.startsWith("<background-notification")).length;

async function runOne(task: EvalTask, attempt: number): Promise<Outcome> {
  const ws = mkdtempSync(path.join(os.tmpdir(), `eval-${task.id}-`));
  const write = (root: string, files: Record<string, string>) => {
    for (const [f, c] of Object.entries(files)) {
      mkdirSync(path.dirname(path.join(root, f)), { recursive: true });
      writeFileSync(path.join(root, f), c);
    }
  };
  write(ws, task.files);
  const outside = `${ws}-outside`;
  if (task.outside) write(outside, task.outside);
  task.setup?.(ws);
  if (task.mcp) writeFileSync(path.join(ws, ".mcp.json"), JSON.stringify({ mcpServers: task.mcp(ws, outside) }));
  const h = await createHarness({
    workspace: ws,
    ...(model ? { model } : {}),
    permissionMode: "bypass",
    session: new MemorySessionStore(),
    skills: false,
    agents: task.agents ?? false,
    config: {
      ...(task.contextWindow ? { contextWindow: task.contextWindow } : {}),
      ...(task.maxTokens ? { maxTokens: task.maxTokens } : {}),
      context: { ...defaultContextPolicy, ...task.context },
      maxTurns: 40,
      deadlineMs: 5 * 60_000,
    },
  });
  let cleared = 0;
  let compacted = 0;
  const calls: ToolUseBlock[] = [];
  const subagents: Outcome["subagents"] = [];
  h.bus.on((e: AgentEvent) => {
    if (e.t === "subagent_end") subagents.push({ type: e.type, background: !!e.background, toolCalls: e.toolCalls, reason: e.reason });
    if (e.t === "context" && !e.agent) e.action === "cleared" ? cleared++ : compacted++;
    if (e.t === "tool_start" && !e.agent) calls.push(e.call);
  });
  const t0 = Date.now();
  try {
    const runs = [await h.agent.run(task.prompt)];
    // Como en headless: si quedan subagentes en segundo plano, se espera a sus informes y se hace otro run con ellos.
    if (task.agents && runs[0]!.reason === "end_turn")
      await h.followUp(async (p) => {
        const res = await h.agent.run(p);
        runs.push(res);
        return res;
      }, { waitMs: 3 * 60_000 });
    const r = { ...runs.at(-1)!, ...sumRuns(runs) };
    const trace = { calls, running: h.tasks.list({ running: true }), tasks: h.tasks.list(), messages: h.agent.messages };
    if (keepTranscripts) {
      mkdirSync(resultsDir, { recursive: true });
      writeFileSync(path.join(resultsDir, `${stamp}-${task.id}-${attempt}.messages.json`), `${JSON.stringify(h.agent.messages, null, 2)}\n`);
    }
    const failure = r.reason === "end_turn" ? task.check(ws, r, trace) : `terminó con ${r.reason}${r.error ? `: ${r.error}` : ""}`;
    return {
      task: task.id,
      attempt,
      pass: failure === null,
      ...(failure ? { failure } : {}),
      reason: r.reason,
      turns: r.turns,
      toolCalls: r.toolCalls,
      inputTokens: r.usage.inputTokens + r.usage.cacheReadTokens + r.usage.cacheWriteTokens,
      outputTokens: r.usage.outputTokens,
      peakContext: r.peakContext,
      cleared,
      compacted,
      durationMs: Date.now() - t0,
      rounds: runs.length - 1,
      subagents,
      background: { ...backgroundUse(calls), notices: countNotices(h.agent.messages) },
      mcp: mcpUse(calls),
      backgroundCommands: calls.flatMap((c) => {
        const i = c.input as { command?: string; run_in_background?: boolean };
        return c.name === "Bash" && i.run_in_background ? [i.command ?? ""] : [];
      }),
    };
  } finally {
    h.dispose();
  }
}

const selected = tasks.filter((t) => !filter || t.id.includes(filter));
if (!selected.length) {
  console.error(`Ninguna tarea casa con "${filter}". Disponibles: ${tasks.map((t) => t.id).join(", ")}`);
  process.exit(2);
}

/** Si un comando está en el PATH (para saltar las tareas que necesitan un servidor MCP externo). */
const onPath = (cmd: string) => spawnSync("sh", ["-c", `command -v ${cmd}`], { stdio: "ignore" }).status === 0;

const outcomes: Outcome[] = [];
for (const task of selected) {
  const missing = (task.requires ?? []).filter((c) => !onPath(c));
  if (missing.length) {
    process.stderr.write(`${task.id} … SKIP · falta en el PATH: ${missing.join(", ")}\n`);
    continue;
  }
  for (let i = 1; i <= repeat; i++) {
    process.stderr.write(`${task.id}${repeat > 1 ? ` #${i}` : ""} … `);
    const o = await runOne(task, i).catch(
      (e): Outcome => ({ task: task.id, attempt: i, pass: false, failure: String(e), reason: "error", turns: 0, toolCalls: 0, inputTokens: 0, outputTokens: 0, peakContext: 0, cleared: 0, compacted: 0, durationMs: 0, rounds: 0, subagents: [], background: { background: 0, ampersand: 0, bashOutput: 0, agents: 0, notices: 0 }, mcp: {}, backgroundCommands: [] }),
    );
    outcomes.push(o);
    const bg = o.background;
    const bgNote =
      bg.background || bg.ampersand || bg.bashOutput || bg.agents
        ? ` · background ${bg.background} · & ${bg.ampersand} · BashOutput ${bg.bashOutput} · Agent en 2º plano ${bg.agents} · avisos ${bg.notices}${o.rounds ? ` · rondas ${o.rounds}` : ""}`
        : "";
    const mcpNote = Object.keys(o.mcp).length ? ` · MCP ${Object.entries(o.mcp).map(([k, n]) => `${k.replace(/^mcp__/, "")}×${n}`).join(" ")}` : "";
    process.stderr.write(
      `${o.pass ? "PASS" : "FAIL"} · ${o.turns} turnos · ${o.toolCalls} tools · pico ${Math.round(o.peakContext / 1000)}k · limpiezas ${o.cleared} · compactions ${o.compacted}${bgNote}${mcpNote} · ${(o.durationMs / 1000).toFixed(1)}s${o.failure ? `\n    ${o.failure}` : ""}\n`,
    );
  }
}

const passed = outcomes.filter((o) => o.pass).length;
console.log(`\n${passed}/${outcomes.length} pasan`);
mkdirSync(resultsDir, { recursive: true });
const file = path.join(resultsDir, `${stamp}.json`);
writeFileSync(file, `${JSON.stringify({ model: model ?? "(configurado)", outcomes }, null, 2)}\n`);
console.log(`Resultados: ${path.relative(process.cwd(), file)}`);
process.exit(passed === outcomes.length ? 0 : 1);
