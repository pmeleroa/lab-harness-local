import { stripVTControlCharacters } from "node:util";
import type { AgentEvent, RunEndReason } from "../core/events.js";
import { type Usage, addUsage, emptyUsage } from "../providers/canonical.js";
import type { SessionSummary } from "../session/jsonl-store.js";
import { type Theme, plain } from "./theme.js";

export interface RunStats {
  reason: RunEndReason;
  turns: number;
  toolCalls: number;
  durationMs: number;
  /** Tiempo esperando al modelo (sin tools ni aprobaciones): base de los tok/s. */
  modelMs: number;
  /** Uso del agente principal; el de los subagentes va aparte. */
  usage: Usage;
  subagents: number;
  subagentUsage: Usage;
}

export interface SessionStats {
  id: string;
  prompts: number;
  usage: Usage;
  /** Lo que ocupa la conversación: entrada completa + salida del último turno. */
  contextTokens: number;
}

/** Tamaño de la conversación tras un turno: lo que se reenviará en el siguiente. */
export const contextOf = (u: Usage) => u.inputTokens + u.cacheReadTokens + u.cacheWriteTokens + u.outputTokens;

/** Escucha los eventos del agente y lleva las cuentas de la tarea en curso y de la sesión. */
export class UsageMeter {
  session: SessionStats;
  private running = false;
  private start = 0;
  private tools = 0;
  private modelMs = 0;
  private modelStart: number | null = null;
  private subagents = 0;
  private subagentUsage = emptyUsage();

  constructor(
    id: string,
    private now: () => number = Date.now,
  ) {
    this.session = { id, prompts: 0, usage: emptyUsage(), contextTokens: 0 };
  }

  /** Sesión nueva y vacía (/clear). */
  reset(id: string): void {
    this.session = { id, prompts: 0, usage: emptyUsage(), contextTokens: 0 };
  }

  /** Arranca desde una sesión retomada, con lo que ya consumió. */
  seed(s: SessionSummary): void {
    this.session = { id: s.id, prompts: s.prompts, usage: { ...s.usage }, contextTokens: s.lastTurn ? contextOf(s.lastTurn) : 0 };
  }

  /** Devuelve las estadísticas de la tarea al llegar su run_end. */
  onEvent(e: AgentEvent): RunStats | null {
    const now = this.now();
    // Un subagente: su consumo cuenta para la tarea y la sesión, pero no su contexto, ni sus tiempos, ni su run_end.
    // Uno en segundo plano corre fuera de la tarea: solo para la sesión.
    if (e.agent) {
      if (e.t === "turn_end") {
        this.session.usage = addUsage(this.session.usage, e.usage);
        if (!e.agent.background) this.subagentUsage = addUsage(this.subagentUsage, e.usage);
      }
      return null;
    }
    if ((e.t === "subagent_start" || e.t === "subagent_end") && e.background) return null;
    if (!this.running && e.t !== "run_end") {
      this.running = true;
      this.start = now;
      this.tools = 0;
      this.modelMs = 0;
      this.subagents = 0;
      this.subagentUsage = emptyUsage();
      this.session.prompts++;
    }
    switch (e.t) {
      case "state":
        if (this.modelStart !== null) this.modelMs += now - this.modelStart;
        this.modelStart = e.state === "awaiting_model" ? now : null;
        return null;
      case "turn_end":
        this.session.usage = addUsage(this.session.usage, e.usage);
        this.session.contextTokens = contextOf(e.usage);
        return null;
      case "tool_end":
        this.tools++;
        return null;
      case "subagent_end":
        this.subagents++;
        return null;
      case "run_end": {
        if (this.modelStart !== null) this.modelMs += now - this.modelStart;
        this.modelStart = null;
        this.running = false;
        return {
          reason: e.reason,
          turns: e.turns,
          toolCalls: this.tools,
          durationMs: now - this.start,
          modelMs: this.modelMs,
          usage: e.usage,
          subagents: this.subagents,
          subagentUsage: this.subagentUsage,
        };
      }
      default:
        return null;
    }
  }
}

export interface FooterOptions {
  contextWindow: number;
  /** Si el provider usa caché de prompts. Si no, el % de caché no aporta nada y se oculta. */
  cache: boolean;
  width?: number;
  /** Modelo que ha respondido. Tras un /model, deja claro cuál se está usando. */
  model?: string;
  /** Solo en el REPL: en headless la línea de sesión sobra. */
  session?: SessionStats;
}

export function compact(n: number): string {
  if (n < 1_000) return String(n);
  if (n < 10_000) return `${(n / 1_000).toFixed(1).replace(/\.0$/, "")}k`;
  if (n < 1_000_000) return `${Math.round(n / 1_000)}k`;
  return `${(n / 1_000_000).toFixed(1).replace(/\.0$/, "")}M`;
}

export function duration(ms: number): string {
  if (ms < 1_000) return `${ms}ms`;
  if (ms < 60_000) return `${(ms / 1_000).toFixed(1)}s`;
  const s = Math.round(ms / 1_000);
  return `${Math.floor(s / 60)}m ${String(s % 60).padStart(2, "0")}s`;
}

type RGB = [number, number, number];
const GREEN: RGB = [80, 200, 120];
const YELLOW: RGB = [240, 200, 60];
const RED: RGB = [240, 80, 80];

const rgb = (t: Theme, [r, g, b]: RGB) => (s: string) => (t.enabled ? `\x1b[38;2;${r};${g};${b}m${s}\x1b[0m` : s);

/** Verde -> amarillo a la mitad -> rojo al final. */
function heat(p: number): RGB {
  const [a, b, k] = p < 0.5 ? [GREEN, YELLOW, p / 0.5] : [YELLOW, RED, (p - 0.5) / 0.5];
  return a.map((v, i) => Math.round(v + (b[i]! - v) * k)) as RGB;
}

const PARTIAL = ["", "▏", "▎", "▍", "▌", "▋", "▊", "▉"];

/** Barra con resolución de 1/8 de celda; cada celda llena toma el color de su posición. */
export function contextBar(p: number, cells: number, t: Theme): string {
  const eighths = Math.round(Math.min(1, Math.max(0, p)) * cells * 8);
  const full = Math.floor(eighths / 8);
  const rest = eighths % 8;
  let bar = "";
  for (let i = 0; i < full; i++) bar += rgb(t, heat((i + 0.5) / cells))("█");
  if (rest) bar += rgb(t, heat((full + 0.5) / cells))(PARTIAL[rest]!);
  bar += t.muted("░".repeat(cells - full - (rest ? 1 : 0)));
  return `${t.muted("▕")}${bar}${t.muted("▏")}`;
}

const width = (s: string) => stripVTControlCharacters(s).length;

/** Une segmentos y, si no caben, quita los de menor prioridad (mayor número) hasta que caben. */
function fit(prefix: string, segs: { text: string; drop: number }[], max: number, sep: string): string {
  let kept = segs;
  const render = () => prefix + kept.map((s) => s.text).join(sep);
  while (width(render()) > max && kept.some((s) => s.drop > 0)) {
    const worst = Math.max(...kept.map((s) => s.drop));
    kept = kept.filter((s) => s.drop !== worst);
  }
  return render();
}

const STATUS: Partial<Record<RunEndReason, [string, keyof Theme]>> = {
  end_turn: ["✓", "ok"],
  aborted: ["■", "warn"],
  error: ["✗", "error"],
  refusal: ["✗", "error"],
  empty_response: ["✗", "error"],
};

export function formatFooter(run: RunStats, o: FooterOptions, t: Theme = plain): string {
  const max = (o.width ?? 100) - 1;
  const num = (n: string) => t.bold(n);
  const [icon, tone] = STATUS[run.reason] ?? ["▲", "warn"];
  const toneFn = t[tone] as (s: string) => string;
  const u = run.usage;

  const segs: { text: string; drop: number }[] = [
    { text: `${toneFn(icon)} ${toneFn(run.reason)}`, drop: 0 },
    ...(o.model ? [{ text: `${t.heading("◆")} ${t.accent(o.model)}`, drop: 1 }] : []),
    { text: `${t.accent("↻")} ${num(String(run.turns))} ${t.muted(run.turns === 1 ? "turno" : "turnos")}`, drop: 2 },
  ];
  if (run.toolCalls)
    segs.push({ text: `${t.path("◇")} ${num(String(run.toolCalls))} ${t.muted(run.toolCalls === 1 ? "tool" : "tools")}`, drop: 3 });
  segs.push({ text: `${t.path("◷")} ${num(duration(run.durationMs))}`, drop: 1 });
  if (u.outputTokens && run.modelMs >= 50)
    segs.push({ text: `${t.warn("»")} ${num(String(Math.round(u.outputTokens / (run.modelMs / 1_000))))} ${t.muted("tok/s")}`, drop: 4 });
  segs.push({ text: `${t.accent("↑")} ${num(compact(u.inputTokens + u.cacheReadTokens + u.cacheWriteTokens))}  ${t.heading("↓")} ${num(compact(u.outputTokens))}`, drop: 0 });
  const totalIn = u.inputTokens + u.cacheReadTokens + u.cacheWriteTokens;
  if (o.cache && totalIn)
    segs.push({ text: `${t.ok("◉")} ${num(`${Math.round((u.cacheReadTokens / totalIn) * 100)}%`)} ${t.muted("caché")}`, drop: 3 });
  if (run.subagents) {
    const su = run.subagentUsage;
    segs.push({
      text: `${t.accent("⑂")} ${num(String(run.subagents))} ${t.muted(run.subagents === 1 ? "subagente" : "subagentes")} ${t.accent("↑")} ${num(compact(su.inputTokens + su.cacheReadTokens + su.cacheWriteTokens))} ${t.heading("↓")} ${num(compact(su.outputTokens))}`,
      drop: 2,
    });
  }

  const lines = [fit(t.muted("╰─ "), segs, max, "   ")];

  if (o.session) {
    const s = o.session;
    const su = s.usage;
    const p = o.contextWindow ? s.contextTokens / o.contextWindow : 0;
    const pctTone = p >= 0.8 ? t.error : p >= 0.5 ? t.warn : t.ok;
    const ctx =
      `${t.muted("ctx")} ${contextBar(p, 16, t)} ${num(compact(s.contextTokens))}${t.muted(`/${compact(o.contextWindow)}`)} ` +
      pctTone(t.bold(`${Math.round(p * 100)}%`)) +
      (p >= 0.8 ? ` ${t.warn("→ /clear")}` : "");
    const sessSegs = [
      { text: `${t.muted("sesión")} ${t.accent(s.id.slice(0, 8))}`, drop: 2 },
      { text: `${num(String(s.prompts))} ${t.muted(s.prompts === 1 ? "prompt" : "prompts")}`, drop: 3 },
      {
        text: `${t.accent("↑")} ${num(compact(su.inputTokens + su.cacheReadTokens + su.cacheWriteTokens))}  ${t.heading("↓")} ${num(compact(su.outputTokens))}`,
        drop: 1,
      },
      { text: ctx, drop: 0 },
    ];
    lines.push(fit("   ", sessSegs, max, t.muted("  ·  ")));
  }
  return `${lines.join("\n")}\n`;
}
