import type { TaskNotification } from "../core/background.js";
import type { AgentEvent, AgentRef } from "../core/events.js";
import type { ToolResultBlock, ToolUseBlock } from "../providers/canonical.js";
import { compact, duration } from "./footer.js";
import type { Theme } from "./theme.js";

/**
 * Las líneas de la conversación (tools, subagentes, avisos), sin el salto final.
 * Las comparten el REPL de readline y la TUI: cambia cómo se pintan, no qué dicen.
 */

/** "⏺ Read(src/x.ts)", "⚡ Skill pdf". null para Agent: lo cuenta subagent_start, que ya sabe su id. */
export function toolHeader(call: ToolUseBlock, t: Theme): string | null {
  if (call.name === "Agent") return null;
  if (call.name === "Skill") {
    const name = String((call.input as { skill?: unknown }).skill ?? "?");
    return `${t.warn("⚡")} ${t.tool("Skill")} ${t.accent(name)}`;
  }
  return `${t.accent("⏺")} ${t.tool(call.name)}${t.muted("(")}${styledArg(call.input, t)}${t.muted(")")}`;
}

/** "  ⎿ ✓ 214 líneas · 3ms". null si no hay nada que contar (Agent ya resumido en subagent_end). */
export function toolResultLine(call: ToolUseBlock, result: ToolResultBlock, durationMs: number, t: Theme): string | null {
  const elbow = t.muted("  ⎿ ");
  if (call.name === "Agent") {
    // Solo si ni siquiera llegó a arrancar: el resto lo cuenta subagent_end.
    return result.is_error && !result.content.startsWith("[subagent") ? `${elbow}${t.error(`✗ ${firstLine(result.content)}`)}` : null;
  }
  if (result.is_error) return `${elbow}${t.error(`✗ ${firstLine(result.content)}`)}`;
  if (call.name === "Skill")
    return result.content.startsWith("<skill ")
      ? `${elbow}${t.ok("✓")} instrucciones cargadas ${t.muted(`· ${compact(Math.ceil(result.content.length / 4))} tokens`)}`
      : `${elbow}${t.ok("✓")} ya estaba cargada ${t.muted("· no se repite")}`;
  return `${elbow}${t.ok("✓")} ${firstLine(result.content)} ${t.muted(`· ${durationMs}ms`)}`;
}

export function subagentHeader(e: { type: string; id: string; description: string }, t: Theme): string {
  return `${t.accent("⏺")} ${t.tool("Agent")} ${t.accent(`${e.type}·${e.id}`)} ${t.muted(`· ${e.description}`)}`;
}

/** Un subagente lanzado en segundo plano: una línea al arrancar; lo demás va a /tasks y al aviso. */
export function backgroundSubagentLine(e: { type: string; id: string; description: string }, t: Theme): string {
  return `${t.accent("◦")} ${t.muted(`agent·${e.id}`)} ${t.accent(e.type)} ${e.description} ${t.muted("· en segundo plano")}`;
}

export function subagentEndLine(e: Extract<AgentEvent, { t: "subagent_end" }>, t: Theme): string {
  const [icon, tone] =
    e.reason === "end_turn" ? ["✓", t.ok] : e.reason === "aborted" ? ["■", t.warn] : e.reason === "error" || e.reason === "empty_response" ? ["✗", t.error] : ["▲", t.warn];
  const u = e.usage;
  return (
    `${t.muted("  ⎿ ")}${tone(`${icon} ${e.reason === "end_turn" ? "informe listo" : e.reason}`)} ${t.accent(`${e.type}·${e.id}`)} ` +
    t.muted(
      `· ${e.turns} turnos · ${e.toolCalls} tools · ${duration(e.durationMs)} · ↑ ${compact(u.inputTokens + u.cacheReadTokens + u.cacheWriteTokens)} ↓ ${compact(u.outputTokens)}`,
    )
  );
}

/** Un evento de un subagente, colgando de la cabecera ⏺ Agent con el mismo id. null si no se muestra. */
export function subagentEventLine(e: AgentEvent & { agent: AgentRef }, t: Theme): string | null {
  const tag = `${t.muted("  │")} ${t.accent(`${e.agent.type}·${e.agent.id}`)}`;
  switch (e.t) {
    case "tool_start":
      return `${tag} ${t.tool(e.call.name)}${t.muted("(")}${styledArg(e.call.input, t)}${t.muted(")")}`;
    case "tool_end":
      return e.result.is_error ? `${tag} ${t.error(`✗ ${firstLine(e.result.content)}`)}` : null;
    case "permission_decision":
      return e.decision === "deny" && e.source !== "user" ? `${tag} ${t.error("✗ denegado:")} ${t.tool(e.call.name)} ${t.muted(firstLine(e.reason))}` : null;
    case "hook_blocked":
      return `${tag} ${t.error("✗ bloqueado por un hook:")} ${t.tool(e.call.name)} ${t.muted(firstLine(e.message))}`;
    case "warning":
      return `${tag} ${t.warn(`! ${e.message}`)}`;
    case "context":
      return `${tag} ${contextLine(e, t)}`;
    default:
      return null;
  }
}

/** "⟲ contexto compactado · 142k → 6k tokens". */
/** Una tarea en segundo plano terminó con el agente parado: va antes del turno que lanza su aviso. */
export function taskNotificationLine(n: TaskNotification, t: Theme): string {
  const { task } = n;
  const status = task.status === "completed" ? t.ok("terminó") : task.status === "killed" ? t.warn("muerta") : t.error("falló");
  const code = task.kind === "shell" && task.exitCode != null ? t.muted(` (exit ${task.exitCode})`) : "";
  return `${t.accent("●")} ${t.muted(`${task.kind}·${task.id}`)} ${status}${code} ${t.muted(task.description)}`;
}

export function contextLine(e: Extract<AgentEvent, { t: "context" }>, t: Theme): string {
  const what =
    e.action === "compacted"
      ? "contexto compactado"
      : `${e.count} resultado${e.count === 1 ? "" : "s"} de tools antiguo${e.count === 1 ? "" : "s"} limpiado${e.count === 1 ? "" : "s"}`;
  return `${t.accent("⟲")} ${t.muted(`${what} · ${compact(e.before)} → ${compact(e.after)} tokens`)}`;
}

/**
 * Una llamada que no llegó a ejecutarse: la denegó una regla, el modo o nadie pudo contestar, o la bloqueó un hook.
 * Su cabecera y, debajo, por qué, que es lo que recibe el modelo.
 */
export function blockedCallLines(call: ToolUseBlock, why: string, t: Theme): string {
  return [toolHeader(call, t), `${t.muted("  ⎿ ")}${t.error(`✗ ${why}`)}`].filter((x): x is string => !!x).join("\n");
}

/** El argumento principal de una tool, coloreado según lo que es: comando, ruta o JSON. */
export function styledArg(input: unknown, t: Theme): string {
  const o = (input ?? {}) as Record<string, unknown>;
  const s = summarize(input);
  if (o.command !== undefined) return t.code(s);
  if (o.file_path !== undefined) return t.path(s);
  if (o.pattern !== undefined) return t.code(s);
  return t.muted(s);
}

export function summarize(input: unknown): string {
  const o = (input ?? {}) as Record<string, unknown>;
  const v = o.command ?? o.file_path ?? patternArg(o) ?? JSON.stringify(input);
  const s = String(v).replace(/\s+/g, " ");
  return s.length > 120 ? `${s.slice(0, 117)}...` : s;
}

/** Glob y Grep: el patrón y, si no es la raíz, dónde se busca. */
function patternArg(o: Record<string, unknown>): string | undefined {
  if (typeof o.pattern !== "string") return undefined;
  return typeof o.path === "string" ? `${o.pattern} in ${o.path}` : o.pattern;
}

/** La primera línea con texto, entera: el motivo de un hook o del motor es lo que lee el modelo. */
export const reasonLine = (s: string): string => (s.split("\n").find((x) => x.trim()) ?? "").trim();

export function firstLine(s: string): string {
  const l = s.split("\n").find((x) => x.trim()) ?? "";
  return l.length > 100 ? `${l.slice(0, 97)}...` : l;
}
