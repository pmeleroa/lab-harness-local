import type { AgentEvent } from "../core/events.js";
import type { Usage } from "../providers/canonical.js";

/**
 * La salida de texto del lab desde la parte 2: la respuesta por stdout y, por stderr, cada llamada, su resultado, el
 * contexto de cada turno, las denegaciones y los subagentes. Es la del modo sin interfaz con `--output-format text` y
 * la de la REPL de línea (`--no-tui`). La TUI y `stream-json` leen los mismos eventos.
 */
export interface TextRendererOptions {
  /** La ventana del agente principal ahora (cambia con `/model`). */
  contextWindow: () => number;
  /** Si hay terminal para preguntar: con ella, un `ask` denegado ya lo vio el usuario. */
  canAsk: boolean;
  stdout?: (s: string) => void;
  stderr?: (s: string) => void;
}

export interface TextRenderer {
  onEvent(e: AgentEvent): void;
  /** Una línea por stderr, cerrando antes la respuesta si iba a medias. */
  line(s: string): void;
  /** Si la respuesta acabó en salto de línea. */
  readonly atLineStart: boolean;
}

/** 1234 -> 1,2k; 4096 -> 4,1k */
export const k = (n: number) => (n >= 1_000 ? `${(n / 1_000).toFixed(1).replace(".", ",")}k` : String(n));

/** Salida de un comando, sangrada y con 20 líneas como mucho. */
const indent = (s: string) => {
  const lines = s.split("\n");
  const shown = lines.length > 20 ? [...lines.slice(0, 20), `… (${lines.length - 20} líneas más)`] : lines;
  return shown.map((l) => `  | ${l}`).join("\n");
};

const short = (v: unknown) => {
  const s = JSON.stringify(v);
  return s.length > 100 ? `${s.slice(0, 100)}…` : s;
};

const oneLine = (s: string, max: number) => {
  const flat = s.replace(/\s+/g, " ").trim();
  return flat.length > max ? `${flat.slice(0, max)}…` : flat;
};

/** Lo que ocupa un turno: entrada (con caché) y salida. */
const used = (u: Usage) => u.inputTokens + u.cacheReadTokens + u.cacheWriteTokens + u.outputTokens;

/** Entrada total (lo que se envió, también lo que el servidor sirvió de su caché) y salida. */
export const tokens = (u: Usage) =>
  `${u.inputTokens + u.cacheReadTokens + u.cacheWriteTokens} tokens de entrada${u.cacheReadTokens ? ` (${u.cacheReadTokens} de caché)` : ""}, ${u.outputTokens} de salida`;

export function createTextRenderer(o: TextRendererOptions): TextRenderer {
  const stdout = o.stdout ?? ((s: string) => void process.stdout.write(s));
  const stderr = o.stderr ?? ((s: string) => void process.stderr.write(s));
  const ctxLine = (u: Usage) => {
    const w = o.contextWindow();
    return `ctx ${k(used(u))}/${k(w)} (${Math.round((used(u) / w) * 100)}%)`;
  };
  const contextLine = (e: Extract<AgentEvent, { t: "context" }>) =>
    `~ ${e.action === "cleared" ? `limpiados ${e.count} resultados antiguos` : "conversación compactada"}: ${k(e.before)} -> ${k(e.after)} tokens`;
  /** Una denegación que el usuario no vio: la de una regla o modo, o un `ask` sin nadie que contestara. */
  const denyLine = (e: Extract<AgentEvent, { t: "permission_decision" }>) =>
    e.decision === "deny" && (e.source === "policy" || e.source === "unattended" || !o.canAsk)
      ? `x ${e.call.name} denegado: ${e.reason}${e.source === "policy" ? "" : " (sin terminal para preguntar)"}`
      : null;

  /**
   * Un evento de un subagente, sangrado y con su etiqueta: sus tools, los errores, su contexto. Su texto no se enseña:
   * es para el principal, que solo recibe el informe final.
   */
  const subagentLine = (e: AgentEvent, tag: string): string | null => {
    const pre = `  · ${tag}`;
    switch (e.t) {
      case "tool_start":
        return `${pre} > ${e.call.name} ${short(e.call.input)}`;
      case "tool_end":
        return e.result.is_error ? `${pre}   error: ${e.result.content.split("\n")[0]!.slice(0, 120)}` : null;
      case "hook_blocked":
        return `${pre} x bloqueado por un hook: ${e.message}`;
      case "permission_decision": {
        const d = denyLine(e);
        return d ? `${pre} ${d}` : null;
      }
      case "warning":
        return `${pre} ! ${e.message}`;
      case "context":
        return `${pre} ${contextLine(e)}`;
      case "turn_end":
        return `${pre} ${e.truncated ? "ctx ? (el servidor recortó la conversación)" : ctxLine(e.usage)}`;
      default:
        return null;
    }
  };

  /** Prompt de cada llamada a Agent, por id de tool_use. */
  const agentPrompts = new Map<string, string>();
  let atLineStart = true;
  const writeLine = (line: string) => {
    if (!atLineStart) stdout("\n");
    stderr(`${line}\n`);
    atLineStart = true;
  };

  const onEvent = (e: AgentEvent) => {
    // Uno en segundo plano: nada de lo que hace (su resultado llega como aviso). Lo cuentan task_start y task_end.
    if (e.agent?.background || ((e.t === "subagent_start" || e.t === "subagent_end") && e.background)) return;
    if (e.agent) {
      const line = subagentLine(e, `${e.agent.type}·${e.agent.id}`);
      if (line) writeLine(line);
      return;
    }
    if (e.t === "text_delta") {
      stdout(e.text);
      atLineStart = e.text.endsWith("\n");
      return;
    }
    // El razonamiento no va a la salida de texto: lo guarda el transcript y lo enseñan la TUI y `stream-json`.
    if (e.t === "thinking_delta") return;
    const isAgentCall = (e.t === "tool_start" || e.t === "tool_end") && e.call.name === "Agent";
    // El prompt que escribe el principal es todo lo que sabrá el subagente: se guarda para enseñarlo al arrancar.
    if (isAgentCall && e.t === "tool_start") agentPrompts.set(e.call.id, String((e.call.input as { prompt?: unknown }).prompt ?? ""));
    const line =
      e.t === "subagent_start"
        ? `> Agent ${e.type}·${e.id}: ${e.description}\n  prompt: ${oneLine(agentPrompts.get(e.toolUseId) ?? "", 300)}`
        : e.t === "subagent_end"
          ? `  < ${e.type}·${e.id} ${e.reason === "end_turn" ? "informe listo" : e.reason}: ${e.turns} turnos, ${e.toolCalls} llamadas, ` +
            `contexto máximo ${k(e.peakContext)}, ${k(e.usage.inputTokens + e.usage.cacheReadTokens + e.usage.cacheWriteTokens)} tokens de entrada, ` +
            `${k(e.usage.outputTokens)} de salida, ${Math.round(e.durationMs / 1000)} s`
          : isAgentCall && e.t === "tool_start"
            ? null // lo cuenta subagent_start, que ya sabe su id; o task_start, si va en segundo plano
            : isAgentCall && e.t === "tool_end"
              ? e.result.content.startsWith("Started agent·")
                ? null
                : /^agent·\S+ is already running/.test(e.result.content)
                  ? `  ${e.result.content.split(" ")[0]} ya está en marcha con la misma tarea: no se relanza`
                  : e.result.is_error && !e.result.content.startsWith("[subagent")
                    ? `  error: ${e.result.content.split("\n")[0]}`
                    : `  al principal vuelve un informe de ~${k(Math.ceil(e.result.content.length / 4))} tokens`
              : null;
    if (line !== null || e.t === "subagent_start" || e.t === "subagent_end" || isAgentCall) {
      if (line !== null) writeLine(line);
      return;
    }
    const other =
      e.t === "permission_decision"
        ? // Una regla que deniega se ve siempre. Un `ask` que se convierte en `deny` solo cuando no había nadie a quien
          // preguntar: con terminal, el usuario ya vio el prompt.
          denyLine(e)
        : e.t === "tool_start"
          ? `> ${e.call.name} ${short(e.call.input)}`
          : e.t === "hook_blocked"
            ? // Ni se pidió permiso ni se ejecutó: se enseña la llamada y lo que el hook le dice al modelo.
              `> ${e.call.name} ${short(e.call.input)}\nx bloqueado por un hook: ${e.message}`
            : e.t === "tool_end"
              ? `  ${e.result.is_error ? "error" : "ok"} (${e.durationMs} ms${e.result.content.includes("characters omitted") ? ", recortado al tope" : ""})` +
                // De un comando se enseña también lo que devolvió: es lo que el modelo va a leer.
                (e.call.name === "Bash" ? `\n${indent(e.result.content)}` : "")
              : e.t === "task_start"
                ? `& ${e.kind}·${e.id} en segundo plano: ${e.description}`
                : e.t === "task_end"
                  ? `& ${e.kind}·${e.id} ${e.status}${e.exitCode != null ? ` (código ${e.exitCode})` : ""}`
                  : e.t === "warning"
                    ? `! ${e.message}`
                    : e.t === "context"
                      ? contextLine(e)
                      : e.t === "turn_end"
                        ? e.truncated
                          ? "ctx ? (el servidor recortó la conversación)"
                          : ctxLine(e.usage)
                        : null;
    if (other !== null) writeLine(other);
  };

  return {
    onEvent,
    line: writeLine,
    get atLineStart() {
      return atLineStart;
    },
  };
}
