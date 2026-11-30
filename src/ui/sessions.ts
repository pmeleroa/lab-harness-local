import type { Message } from "../providers/canonical.js";
import type { SessionSummary } from "../session/jsonl-store.js";
import { type Theme, plain } from "./theme.js";

/** Los ids se muestran y se aceptan por prefijo: 8 caracteres bastan en la práctica. */
export const shortId = (id: string) => id.slice(0, 8);

export function relativeTime(iso: string, now = Date.now()): string {
  const s = Math.max(0, Math.round((now - Date.parse(iso)) / 1000));
  if (s < 60) return "ahora";
  if (s < 3600) return `hace ${Math.floor(s / 60)} min`;
  if (s < 86_400) return `hace ${Math.floor(s / 3600)} h`;
  if (s < 30 * 86_400) return `hace ${Math.floor(s / 86_400)} d`;
  return iso.slice(0, 10);
}

const clip = (s: string, n: number) => (s.length > n ? `${s.slice(0, n - 1)}…` : s);

/** Valores para el menú de /resume: id corto -> cuándo, cuántos prompts y con qué empezó. */
export function sessionChoices(list: SessionSummary[], currentId?: string, now = Date.now()): Record<string, string> {
  const out: Record<string, string> = {};
  for (const s of list) {
    const tag = `${s.id === currentId ? "(actual) " : ""}${s.forkedFrom ? `(fork de ${shortId(s.forkedFrom)}) ` : ""}`;
    out[shortId(s.id)] = `${tag}${relativeTime(s.updatedAt, now)} · ${s.prompts} prompts · ${clip(s.firstPrompt, 60)}`;
  }
  return out;
}

export function formatSessions(
  list: SessionSummary[],
  o: { current?: string; limit?: number; width?: number; now?: number } = {},
  t: Theme = plain,
): string {
  if (list.length === 0) return `${t.muted("No hay sesiones anteriores en este workspace.")}\n`;
  const rows = list.slice(0, o.limit ?? 20);
  const now = o.now ?? Date.now();
  const when = rows.map((s) => relativeTime(s.updatedAt, now));
  const whenW = Math.max(6, ...when.map((w) => w.length));
  const modelW = Math.max(6, ...rows.map((s) => s.model.length));
  // El primer prompt ocupa lo que quede de ancho, sin hacer wrap.
  const fixed = 2 + 8 + 2 + whenW + 2 + 7 + 2 + modelW + 2;
  const promptW = Math.max(20, (o.width ?? 100) - fixed);

  const out = [`  ${t.muted(`${"ID".padEnd(8)}  ${"ÚLTIMA".padEnd(whenW)}  PROMPTS  ${"MODELO".padEnd(modelW)}  PRIMER PROMPT`)}`];
  rows.forEach((s, i) => {
    const current = s.id === o.current;
    out.push(
      `${current ? t.ok("●") : " "} ${(current ? t.ok : t.accent)(shortId(s.id))}  ${t.muted(when[i]!.padEnd(whenW))}  ${String(s.prompts).padStart(7)}  ${s.model.padEnd(modelW)}  ${clip(s.firstPrompt, promptW)}`,
    );
  });
  out.push("");
  const more = list.length - rows.length;
  out.push(t.muted(`${list.length} ${list.length === 1 ? "sesión" : "sesiones"}${more > 0 ? ` · se muestran las ${rows.length} más recientes` : ""} · /resume <id> para continuar una`));
  return `${out.join("\n")}\n`;
}

/** Recordatorio de dónde se quedó la conversación: último prompt y última respuesta. */
export function formatResumed(s: SessionSummary, messages: Message[], t: Theme = plain, width = 100): string {
  const textOf = (m: Message | undefined) =>
    (m?.content.find((b) => b.type === "text") as { text: string } | undefined)?.text.replace(/\s+/g, " ").trim() ?? "";
  const lastUser = [...messages].reverse().find((m) => m.role === "user" && textOf(m));
  const lastAssistant = [...messages].reverse().find((m) => m.role === "assistant" && textOf(m));
  const how = s.forkedFrom ? `fork de ${shortId(s.forkedFrom)}` : "retomada";
  const out = [
    `${t.ok("↻")} ${t.muted("sesión")} ${t.accent(shortId(s.id))} ${t.muted(`${how} · ${s.prompts} prompts · ${relativeTime(s.updatedAt)}`)}`,
  ];
  if (lastUser) out.push(`  ${t.muted("tú:")}     ${clip(textOf(lastUser), width - 12)}`);
  if (lastAssistant) out.push(`  ${t.muted("agente:")} ${clip(textOf(lastAssistant), width - 12)}`);
  return `${out.join("\n")}\n`;
}
