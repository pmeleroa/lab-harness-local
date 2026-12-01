import os from "node:os";
import path from "node:path";
import type { AgentDefinition } from "../agents/loader.js";
import type { SubagentRun } from "../agents/runs.js";
import type { TaskInfo } from "../core/background.js";
import type { PermissionMode } from "../policy/engine.js";
import { narrowMode } from "../policy/engine.js";
import { compact, duration } from "./footer.js";
import { type Theme, plain } from "./theme.js";

const home = (p: string) => (p.startsWith(os.homedir() + path.sep) ? `~/${path.relative(os.homedir(), p)}` : p);
const display = (p: string, workspace?: string) =>
  workspace && p.startsWith(workspace + path.sep) ? `./${path.relative(workspace, p)}` : home(p);

export interface AgentsViewOptions {
  width?: number;
  workspace?: string;
  /** Modo del agente principal: el efectivo de cada tipo es el más restrictivo de los dos. */
  mode: PermissionMode;
  /** Modelo del agente principal (el de los tipos sin modelo propio). */
  model: string;
  /** Tools del agente principal (las de los tipos sin lista propia). */
  tools: string[];
  /** Subagentes en segundo plano que siguen corriendo. */
  running?: TaskInfo[];
  now?: number;
}

/** Listado de /agents: los tipos de subagente y, debajo, los que han corrido en esta sesión. */
export function formatAgents(defs: AgentDefinition[], runs: SubagentRun[], o: AgentsViewOptions, t: Theme = plain): string {
  if (!defs.length) return `${t.muted("Los subagentes están desactivados.")}\n`;
  const nameW = Math.max(...defs.map((d) => d.name.length));
  const out = [""];
  for (const d of defs) {
    const mode = narrowMode(o.mode, d.mode);
    const tools = (d.tools ?? o.tools).filter((x) => x !== "Agent");
    out.push(
      `  ${t.accent(d.name.padEnd(nameW))}  ${t.muted(d.source.padEnd(9))}  ${t.bold(d.model ?? o.model)}  ${mode === "plan" ? t.ok("solo lectura") : t.warn(mode)}`,
      `  ${" ".repeat(nameW)}  ${t.muted("tools:")} ${tools.map((x) => t.tool(x)).join(t.muted(", "))}${d.maxTurns ? t.muted(` · máx. ${d.maxTurns} turnos`) : ""}`,
      `  ${" ".repeat(nameW)}  ${clip(d.description, Math.max(30, (o.width ?? 100) - nameW - 5))}`,
    );
  }
  const files = [...new Set(defs.flatMap((d) => (d.file ? [path.dirname(d.file)] : [])))];
  out.push(
    "",
    t.muted(`  ${defs.length} tipo${defs.length === 1 ? "" : "s"} · el modelo los lanza con la tool Agent · solo lectura = corren en paralelo`),
    t.muted(`  ${files.length ? `desde: ${files.map((f) => display(f, o.workspace)).join(", ")}` : "define más en .harness/agents/<nombre>.md (proyecto) o ~/.harness/agents/<nombre>.md (usuario)"}`),
  );
  const running = o.running ?? [];
  if (running.length) {
    const now = o.now ?? Date.now();
    out.push("", `  ${t.accent("▸")} ${t.bold("En marcha")} ${t.muted("· en segundo plano")}`);
    for (const r of running) out.push(`    ${t.accent("◦")} ${t.accent(`agent·${r.id}`)}  ${clip(r.description, 50)}  ${t.muted(duration(now - r.startedAt))}`);
    out.push(t.muted("    /stop <id> para pararlo"));
  }
  if (runs.length) out.push("", `  ${t.accent("▸")} ${t.bold("En esta sesión")}`, ...formatRuns(runs, o, t));
  return `${out.join("\n")}\n`;
}

/** Una línea por subagente terminado: tipo, tarea, resultado y consumo. */
export function formatRuns(runs: SubagentRun[], o: { width?: number; workspace?: string }, t: Theme = plain): string[] {
  const tagW = Math.max(...runs.map((r) => r.type.length + 9));
  const descW = Math.min(36, Math.max(...runs.map((r) => r.description.length)));
  return runs.flatMap((r) => {
    const icon = r.reason === "end_turn" ? t.ok("✓") : r.reason === "aborted" ? t.warn("■") : r.reason === "error" || r.reason === "empty_response" ? t.error("✗") : t.warn("▲");
    const u = r.usage;
    const lines = [
      `    ${icon} ${t.accent(`${r.type}·${r.id}`.padEnd(tagW))}  ${clip(r.description, descW).padEnd(descW)}  ` +
        t.muted(`${r.turns} turnos · ${r.toolCalls} tools · ${duration(r.durationMs)} · `) +
        `${t.accent("↑")} ${t.bold(compact(u.inputTokens + u.cacheReadTokens + u.cacheWriteTokens))} ${t.heading("↓")} ${t.bold(compact(u.outputTokens))}`,
    ];
    if (r.transcript) lines.push(`      ${t.muted("transcript:")} ${t.path(display(r.transcript, o.workspace))}`);
    return lines;
  });
}

/**
 * Sección de /context: cada subagente tuvo su propio contexto, que no ocupa el del principal.
 * Aquí solo entra su informe (dentro de "Resultados de tools").
 */
export function formatSubagentContext(runs: SubagentRun[], t: Theme = plain): string {
  if (!runs.length) return "";
  const tagW = Math.max(...runs.map((r) => r.type.length + 9));
  const out = ["", `  ${t.accent("▸")} ${t.bold("Subagentes")} ${t.muted("· contexto propio, fuera de este")}`];
  for (const r of runs)
    out.push(
      `    ${t.muted("└")} ${t.accent(`${r.type}·${r.id}`.padEnd(tagW))}  ${t.muted("llegó a")} ${t.bold(compact(r.peakContext).padStart(5))}  ${t.muted("→ devolvió")} ${t.bold(compact(r.reportTokens).padStart(5))}  ${t.muted(clip(r.description, 40))}`,
    );
  const used = runs.reduce((a, r) => a + r.peakContext, 0);
  const back = runs.reduce((a, r) => a + r.reportTokens, 0);
  out.push(t.muted(`    ${compact(used)} tokens de contexto en los subagentes (el máximo de cada uno) · ${compact(back)} llegaron aquí como informe`));
  return `${out.join("\n")}\n`;
}

function clip(s: string, n: number): string {
  const one = s.replace(/\s+/g, " ").trim();
  return one.length > n ? `${one.slice(0, n - 1)}…` : one;
}
