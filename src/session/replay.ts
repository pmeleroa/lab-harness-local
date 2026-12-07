import { COMPACT_PROMPT } from "../context/manager.js";
import type { AgentConfig } from "../core/loop.js";
import { createHarness } from "../index.js";
import {
  type Block,
  type CanonicalRequest,
  type Message,
  type Provider,
  type ProviderEvent,
  type ToolResultBlock,
  type ToolUseBlock,
  type Usage,
  emptyUsage,
  textOf,
} from "../providers/canonical.js";
import { JsonlSessionStore, MemorySessionStore, RESUME_INTERRUPTED, type SessionRecord, isPrompt } from "./jsonl-store.js";

/**
 * Replay determinista (modo stub) de un transcript: el loop real corre otra vez, pero el modelo y las tools
 * devuelven lo grabado. Sin red ni efectos. Comprueba que el loop produce la misma secuencia de mensajes y
 * compactions: emparejamiento de tools, fusión de mensajes, cuándo se compacta. Los registros que no son mensajes ni
 * compactions (`approval`, `reasoning`, `task`, `usage`...) se pasan por alto.
 */

/** Lo que el loop recibió durante un run, en orden: turnos del modelo, compactions y avisos de tareas entregados. */
type Response =
  | { kind: "assistant"; message: Message; usage: Usage }
  | { kind: "compact"; summary: string }
  | { kind: "notice"; blocks: Block[] };

/** Un prompt con las respuestas que dio el modelo durante su run, o un /compact manual entre runs. */
export type ReplayStep = { kind: "run"; prompt: Block[]; responses: Response[] } | { kind: "compact"; summary: string };

export interface ReplayDivergence {
  /** Posición en la secuencia de mensajes y compactions del transcript. */
  index: number;
  expected: string;
  actual: string;
}

export interface ReplayReport {
  sessionId: string;
  model: string;
  runs: number;
  turns: number;
  compactions: number;
  toolCalls: number;
  /** Runs que en el original se cortaron antes de terminar (Ctrl+C, crash, límite). */
  cut: number;
  divergence: ReplayDivergence | null;
}

class ReplayExhausted extends Error {
  constructor() {
    super("replay: the recorded run has no more responses");
  }
}

/** Parte el transcript en pasos. Una compaction seguida de un prompt (o del final) se hizo entre runs: /compact. */
export function replaySteps(records: SessionRecord[]): ReplayStep[] {
  const steps: ReplayStep[] = [];
  let run: Extract<ReplayStep, { kind: "run" }> | null = null;
  let usage: Usage = emptyUsage();
  for (const [i, r] of records.entries()) {
    if (r.type === "message" && r.notice) {
      if (!run) throw new Error("replay: background notification before the first prompt");
      run.responses.push({ kind: "notice", blocks: r.message.content });
    } else if (r.type === "message" && isPrompt(r)) {
      run = { kind: "run", prompt: r.message.content, responses: [] };
      steps.push(run);
    } else if (r.type === "usage") usage = r.usage;
    else if (r.type === "message" && r.message.role === "assistant") {
      if (!run) throw new Error("replay: assistant message before the first prompt");
      run.responses.push({ kind: "assistant", message: r.message, usage });
      usage = emptyUsage();
    } else if (r.type === "compact") {
      const next = records.slice(i + 1).find((x) => x.type === "message");
      if (run && next && !isPrompt(next)) run.responses.push({ kind: "compact", summary: r.summary });
      else {
        steps.push({ kind: "compact", summary: r.summary });
        run = null;
      }
    }
  }
  return steps;
}

const isCompactRequest = (req: CanonicalRequest) => {
  const last = req.messages.at(-1);
  return !!last?.content.some((b) => b.type === "text" && b.text.startsWith(COMPACT_PROMPT));
};

/** Devuelve las respuestas grabadas en orden. La primera petición que no cuadra queda en `mismatch`. */
export class ReplayProvider implements Provider {
  readonly id = "replay";
  readonly capabilities;
  private queue: Response[] = [];
  mismatch: string | null = null;
  exhausted = false;

  constructor(contextWindow: number) {
    this.capabilities = { cache: false, thinking: true, parallelTools: true, contextWindow };
  }

  load(responses: Response[]): void {
    this.queue = [...responses];
    this.exhausted = false;
  }

  get remaining(): number {
    return this.queue.length;
  }

  /**
   * Bandeja de avisos del replay: el loop la vacía justo antes de cada llamada al modelo, igual que en el original,
   * así que los avisos grabados delante de la siguiente respuesta salen ahora.
   */
  takeNotices(): Block[] {
    const out: Block[] = [];
    while (this.queue[0]?.kind === "notice") out.push(...structuredClone((this.queue.shift() as { blocks: Block[] }).blocks));
    return out;
  }

  async *stream(req: CanonicalRequest): AsyncIterable<ProviderEvent> {
    const wanted = isCompactRequest(req) ? "compact" : "assistant";
    const next = this.queue.shift();
    if (!next) {
      this.exhausted = true;
      throw new ReplayExhausted();
    }
    if (next.kind !== wanted) {
      const has = next.kind === "compact" ? "a compaction" : next.kind === "notice" ? "a background notification" : "a model turn";
      this.mismatch = `the loop asked for ${wanted === "compact" ? "a compaction" : "a model turn"}, the transcript has ${has}`;
      throw new Error(`replay: ${this.mismatch}`);
    }
    if (next.kind === "compact") {
      const message: Message = { role: "assistant", content: [{ type: "text", text: `<summary>${next.summary}</summary>` }] };
      yield { t: "message_end", message, stopReason: "end_turn", usage: emptyUsage() };
      return;
    }
    const text = textOf(next.message);
    if (text) yield { t: "text_delta", text };
    const stopReason = next.message.content.some((b) => b.type === "tool_use") ? "tool_use" : "end_turn";
    yield { t: "message_end", message: structuredClone(next.message), stopReason, usage: next.usage };
  }
}

/** Resultados grabados por tool_use_id. Un tool_use sin resultado (crash) recibe el mismo que pone el resume. */
export function recordedResults(records: SessionRecord[]): (call: ToolUseBlock) => Promise<ToolResultBlock> {
  const byId = new Map<string, ToolResultBlock>();
  for (const r of records)
    if (r.type === "message") for (const b of r.message.content) if (b.type === "tool_result") byId.set(b.tool_use_id, b);
  return async (call) =>
    structuredClone(byId.get(call.id)) ?? { type: "tool_result", tool_use_id: call.id, content: RESUME_INTERRUPTED, is_error: true };
}

type Comparable = { kind: "message"; message: Message } | { kind: "compact"; summary: string; kept?: Message };

/**
 * Mensajes y compactions como los ve el modelo. El loop escribe cada tool_result al acabar su llamada, así que las de
 * un lote en paralelo quedan en el orden en que acabaron: los mensajes seguidos del mismo rol se fusionan, como al
 * retomar, y los resultados se ordenan como las llamadas del assistant anterior.
 */
const comparable = (records: SessionRecord[]): Comparable[] => {
  const out: Comparable[] = [];
  /** Lo que corta la fusión: un mensaje sintético que se salta no junta lo de antes con lo de después. */
  let merge = true;
  for (const r of records) {
    if (r.type === "compact") {
      out.push({ kind: "compact", summary: r.summary, ...(r.kept ? { kept: r.kept } : {}) });
      continue;
    }
    if (r.type !== "message") continue;
    // Resultados sintéticos de un crash: el original no los escribió.
    if (r.message.content.every((b) => b.type === "tool_result" && b.content === RESUME_INTERRUPTED)) {
      merge = false;
      continue;
    }
    const last = out.at(-1);
    if (merge && last?.kind === "message" && last.message.role === r.message.role)
      last.message = { role: last.message.role, content: [...last.message.content, ...r.message.content] };
    else out.push({ kind: "message", message: r.message });
    merge = true;
  }
  for (const [i, c] of out.entries()) {
    const prev = out[i - 1];
    if (c.kind !== "message" || c.message.role !== "user" || prev?.kind !== "message") continue;
    const order = prev.message.content.flatMap((b) => (b.type === "tool_use" ? [b.id] : []));
    const pos = (b: Block) => (b.type === "tool_result" ? order.indexOf(b.tool_use_id) : order.length);
    c.message = { role: "user", content: [...c.message.content].sort((a, b) => pos(a) - pos(b)) };
  }
  return out;
};

const describe = (c: Comparable | undefined): string => {
  if (!c) return "(nothing)";
  if (c.kind === "compact") return `compact: ${c.summary.slice(0, 60)}`;
  const kinds = c.message.content.map((b) => (b.type === "tool_use" ? `tool_use ${b.name}` : b.type === "tool_result" ? `tool_result ${b.tool_use_id}` : b.type));
  return `${c.message.role}: ${kinds.join(", ")}${textOf(c.message) ? ` · "${textOf(c.message).slice(0, 50)}"` : ""}`;
};

/** Primera diferencia entre lo grabado y lo que ha escrito el replay. */
export function firstDivergence(expected: SessionRecord[], actual: SessionRecord[]): ReplayDivergence | null {
  const a = comparable(expected);
  const b = comparable(actual);
  for (let i = 0; i < Math.max(a.length, b.length); i++)
    if (JSON.stringify(a[i]) !== JSON.stringify(b[i])) return { index: i, expected: describe(a[i]), actual: describe(b[i]) };
  return null;
}

export interface ReplayOptions {
  workspace: string;
  /** Transcript a reproducir. */
  file: string;
  /**
   * Configuración con la que corrió el original. La ventana, maxTokens y la política de contexto deciden cuándo
   * se compacta: si no coinciden, el replay diverge en la primera compaction.
   */
  config?: Partial<AgentConfig>;
  /** Solo los primeros N runs. */
  until?: number;
  onRun?: (i: number, prompt: Block[]) => void;
}

export async function replaySession(o: ReplayOptions): Promise<ReplayReport> {
  const records = JsonlSessionStore.readRecords(o.file);
  const meta = records.find((r) => r.type === "meta");
  // Las del primer meta que las tenga: las que vio el modelo al empezar la sesión.
  const mcpMeta = records.find((r) => r.type === "meta" && !!r.mcp);
  const steps = replaySteps(records);
  // La ventana decide cuándo se limpia y se compacta: la del original, que el lab guarda en su `meta`.
  const contextWindow = o.config?.contextWindow ?? (meta?.type === "meta" ? meta.contextWindow : undefined) ?? 200_000;
  const provider = new ReplayProvider(contextWindow);
  const store = new MemorySessionStore();
  const h = await createHarness({
    workspace: o.workspace,
    sandbox: "none",
    // El replay no conecta: los resultados de las tools MCP vienen del transcript.
    mcp: false,
    ...(mcpMeta?.type === "meta" && mcpMeta.mcp ? { mcpTools: mcpMeta.mcp.tools } : {}),
    provider,
    session: store,
    toolExecutor: recordedResults(records),
    notifications: { drain: () => provider.takeNotices() },
    ...(meta?.type === "meta" ? { model: meta.model } : {}),
    config: { ...o.config, contextWindow },
  });
  const report: ReplayReport = {
    sessionId: meta?.type === "meta" ? meta.sessionId : "",
    model: h.model,
    runs: 0,
    turns: 0,
    compactions: 0,
    toolCalls: 0,
    cut: 0,
    divergence: null,
  };
  // Hasta dónde se compara: si se para antes del final, solo lo que se ha reproducido.
  let expected = records;
  try {
    for (const step of steps) {
      if (step.kind === "run" && o.until !== undefined && report.runs >= o.until) {
        expected = records.slice(0, promptIndex(records, report.runs));
        break;
      }
      if (step.kind === "compact") {
        provider.load([{ kind: "compact", summary: step.summary }]);
        await h.agent.compact();
        continue;
      }
      report.runs++;
      o.onRun?.(report.runs, step.prompt);
      provider.load(step.responses);
      const res = await h.agent.run(step.prompt);
      report.turns += res.turns;
      report.toolCalls += res.toolCalls;
      if (provider.mismatch) {
        report.divergence = { index: comparable(store.records).length, expected: "the recorded order of turns", actual: provider.mismatch };
        return report;
      }
      if (provider.exhausted) report.cut++;
      else if (res.reason === "error") {
        report.divergence = { index: comparable(store.records).length, expected: "the run to continue", actual: `error: ${res.error}` };
        return report;
      } else if (provider.remaining > 0) {
        report.divergence = {
          index: comparable(store.records).length,
          expected: `${provider.remaining} more recorded responses`,
          actual: `the run ended (${res.reason})`,
        };
        return report;
      }
    }
    report.divergence = firstDivergence(expected, store.records);
    return report;
  } finally {
    report.compactions = store.records.filter((r) => r.type === "compact").length;
    h.dispose();
  }
}

/** Índice del prompt número `n` (desde 0): el primer registro que no se reproduce. */
function promptIndex(records: SessionRecord[], n: number): number {
  let seen = 0;
  for (const [i, r] of records.entries()) if (isPrompt(r) && seen++ === n) return i;
  return records.length;
}
