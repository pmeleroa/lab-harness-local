import { createHash, randomUUID } from "node:crypto";
import { appendFileSync, mkdirSync, readFileSync, readdirSync, realpathSync, statSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { summaryMessage } from "../context/manager.js";
import type { TaskInfo, TaskKind, TaskStatus } from "../core/background.js";
import { type Message, type ToolResultBlock, type ToolSpec, type Usage, addUsage, emptyUsage } from "../providers/canonical.js";

/**
 * Quién decidió una llamada: una regla, el modo de permisos, la política del motor, el usuario o un hook. Con
 * `unattended`, el motor preguntó y no había nadie para contestar (sin terminal): no decidió nadie, se denegó.
 */
export type ApprovalOrigin = "rule" | "mode" | "policy" | "user" | "hook" | "unattended";
/**
 * De dónde viene una regla: `~/.harness/settings.json` (`user`), `.harness/settings.json` del proyecto (`settings`),
 * `--allow`/`--deny`, un «siempre» o el propio harness.
 */
export type RuleSource = "user" | "settings" | "flag" | "session" | "builtin";

export type SessionRecord =
  | {
      type: "meta";
      ts: string;
      sessionId: string;
      workspace: string;
      model: string;
      /** La ventana de contexto con la que arrancó esta invocación. */
      contextWindow?: number;
      /** Solo en el transcript de un subagente: la sesión que lo lanzó y su tipo. */
      parentSessionId?: string;
      agentType?: string;
      /** Solo en un fork: la sesión de la que se copió y cuántos registros se copiaron. */
      forkedFrom?: { sessionId: string; records: number };
      /** Servidores MCP de la sesión y las tools que vio el modelo: el replay las reconstruye sin conectar. */
      mcp?: { servers: { name: string; status: string; transport: string; tools: number }[]; tools: ToolSpec[] };
    }
  /** En el transcript del principal: un subagente terminó. Su conversación está en `file`. */
  | {
      type: "subagent";
      ts: string;
      id: string;
      agentType: string;
      description: string;
      reason: string;
      turns: number;
      usage: Usage;
      file?: string;
    }
  /**
   * Una tarea en segundo plano empezó (`running`) o terminó. Con el estado final van el resumen que vio (o habría
   * visto) el modelo y, en un shell, el exit code.
   */
  | {
      type: "task";
      ts: string;
      id: string;
      kind: TaskKind;
      description: string;
      status: TaskStatus;
      summary?: string;
      exitCode?: number | null;
    }
  /**
   * La decisión de permisos de una llamada, entre el tool_use y su tool_result. `reason` es el del motor tal cual (o
   * el mensaje del hook); `rule` y `ruleSource`, la regla que decidió. Con `origin: "user"`, `answer` y, si dijo que no
   * con texto, `feedback`. Con `origin: "unattended"`, ni `answer` ni `feedback`: nadie contestó. Una llamada que no
   * llegó a decidirse (input inválido, tool desconocida, un corte) no tiene.
   */
  | {
      type: "approval";
      ts: string;
      toolUseId: string;
      tool: string;
      decision: "allow" | "deny";
      origin: ApprovalOrigin;
      reason: string;
      rule?: string;
      ruleSource?: RuleSource;
      answer?: "once" | "always" | "no";
      feedback?: string;
    }
  /**
   * `notice`: avisos de tareas que el loop añadió a mitad de un run (detrás del prompt o de los tool_result). No es
   * un prompt: el replay los vuelve a entregar en el mismo punto.
   */
  | { type: "message"; ts: string; message: Message; notice?: true }
  | { type: "usage"; ts: string; turn: number; usage: Usage }
  /**
   * El razonamiento del modelo en un turno, tal como llegó (`reasoning` o `reasoning_content`). Se guarda, pero no se
   * restaura ni se reenvía: `readMessages` lo pasa por alto, así que el modelo nunca lo vuelve a ver.
   */
  | { type: "reasoning"; ts: string; turn: number; text: string }
  /** La conversación se compactó: desde aquí, empieza por el resumen (y el prompt conservado, si lo hay). */
  | { type: "compact"; ts: string; summary: string; kept?: Message };

export interface SessionStore {
  readonly id: string;
  append(r: SessionRecord): void;
}

/**
 * Las sesiones viven fuera de cualquier workspace, en `~/.harness/sessions`: dentro, el agente podría leerlas sin
 * preguntar, encontrarlas con Grep y reescribirlas. El motor deniega escribir aquí y el sandbox lo oculta.
 */
export const sessionsRoot = (): string => path.join(os.homedir(), ".harness", "sessions");

/**
 * Carpeta de un workspace: su nombre y 8 caracteres del hash de su ruta real (`tienda-demo-3f2a9c1b`). Se lee con
 * `ls`, no choca entre dos rutas con el mismo nombre y no cambia con cómo se escriba la ruta.
 */
export function workspaceKey(workspace: string): string {
  let real = path.resolve(workspace);
  try {
    real = realpathSync(real);
  } catch {
    // aún no existe: la ruta tal cual
  }
  const hash = createHash("sha256").update(real).digest("hex").slice(0, 8);
  return `${path.basename(real) || "root"}-${hash}`;
}

/** Transcripts de un workspace. */
export const sessionsDirOf = (workspace: string): string => path.join(sessionsRoot(), workspaceKey(workspace));

/** Directorio de los transcripts de los subagentes de una sesión (fuera de listSessions: no acaba en .jsonl). */
export const subagentsDir = (sessionsDir: string, sessionId: string) => path.join(sessionsDir, sessionId, "agents");

/**
 * Append-only: cada línea es un registro autocontenido. Un crash a mitad de
 * escritura pierde como mucho la última línea.
 *
 * El fichero no se crea hasta el primer mensaje: arrancar y salir sin escribir nada no deja sesión.
 * Con un `id` existente, se sigue escribiendo en el mismo fichero (resume).
 */
export class JsonlSessionStore implements SessionStore {
  readonly id: string;
  readonly file: string;
  private held: SessionRecord[] = [];

  constructor(
    private dir: string,
    id: string = randomUUID(),
  ) {
    this.id = id;
    this.file = path.join(dir, `${id}.jsonl`);
  }

  append(r: SessionRecord): void {
    if (r.type === "meta" && !this.exists()) {
      this.held.push(r);
      return;
    }
    const pending = this.held.splice(0);
    mkdirSync(this.dir, { recursive: true });
    appendFileSync(this.file, [...pending, r].map((x) => `${JSON.stringify(x)}\n`).join(""));
  }

  private exists(): boolean {
    try {
      statSync(this.file);
      return true;
    } catch {
      return false;
    }
  }

  /** Registros del fichero en orden. Las líneas ilegibles (truncadas por un crash) se saltan. */
  static readRecords(file: string): SessionRecord[] {
    const out: SessionRecord[] = [];
    for (const line of readFileSync(file, "utf8").split("\n")) {
      if (!line) continue;
      try {
        out.push(JSON.parse(line) as SessionRecord);
      } catch {
        // línea truncada por crash
      }
    }
    return out;
  }

  /**
   * Reconstruye la conversación fusionando mensajes consecutivos del mismo rol, como hace el loop. Desde el último
   * `compact`, y solo los `message`: `approval`, `reasoning`, `task`, `subagent` y `usage` se guardan, pero no se
   * restauran.
   */
  static readMessages(file: string): Message[] {
    const out: Message[] = [];
    for (const r of JsonlSessionStore.readRecords(file)) {
      if (r.type === "compact") {
        const m = summaryMessage(r.summary);
        if (r.kept) m.content.push(...r.kept.content);
        out.splice(0, out.length, m);
        continue;
      }
      if (r.type !== "message") continue;
      const last = out.at(-1);
      if (last && last.role === r.message.role) last.content.push(...r.message.content);
      else out.push({ role: r.message.role, content: [...r.message.content] });
    }
    return out;
  }
}

/** Lo que `--continue`, `--resume`, `/sessions` y el resumen al retomar necesitan saber de una sesión. */
export interface SessionSummary {
  id: string;
  file: string;
  startedAt: string;
  updatedAt: string;
  /** El del último `meta`: un `/model` o una retomada pueden cambiarlo. */
  model: string;
  /** Si es un fork, la sesión de origen. */
  forkedFrom?: string;
  /** Prompts del usuario (no cuenta los mensajes de tool_result ni los avisos). */
  prompts: number;
  messages: number;
  firstPrompt: string;
  /** Tokens acumulados de todos los turnos, también los de los subagentes. */
  usage: Usage;
  /** Uso del último turno del principal: su tamaño es lo que ocupa hoy la conversación en el contexto. */
  lastTurn: Usage | null;
}

/** Resumen de un fichero de sesión. null si no tiene mensajes (o no se puede leer). */
export function summarizeSession(file: string): SessionSummary | null {
  let records: SessionRecord[];
  try {
    records = JsonlSessionStore.readRecords(file);
  } catch {
    return null;
  }
  const s: SessionSummary = {
    id: path.basename(file, ".jsonl"),
    file,
    startedAt: "",
    updatedAt: statSync(file).mtime.toISOString(),
    model: "",
    prompts: 0,
    messages: 0,
    firstPrompt: "",
    usage: emptyUsage(),
    lastTurn: null,
  };
  for (const r of records) {
    if (r.type === "meta") {
      s.startedAt ||= r.ts;
      s.model = r.model;
      if (r.forkedFrom) s.forkedFrom ??= r.forkedFrom.sessionId;
    } else if (r.type === "usage") {
      s.usage = addUsage(s.usage, r.usage);
      s.lastTurn = r.usage;
    } else if (r.type === "subagent") {
      // El consumo de los subagentes cuenta para la sesión, pero no para su contexto (lastTurn).
      s.usage = addUsage(s.usage, r.usage);
    } else if (r.type === "message") {
      s.messages++;
      const text = r.message.content.find((b) => b.type === "text");
      if (isUserPrompt(r)) {
        s.prompts++;
        if (text?.type === "text") s.firstPrompt ||= text.text.replace(/\s+/g, " ").trim();
      }
    }
  }
  return s.messages ? s : null;
}

/** Sesiones con contenido, de la más reciente a la más antigua. */
export function listSessions(dir: string): SessionSummary[] {
  let names: string[];
  try {
    names = readdirSync(dir).filter((n) => n.endsWith(".jsonl"));
  } catch {
    return [];
  }
  return names
    .map((n) => summarizeSession(path.join(dir, n)))
    .filter((s): s is SessionSummary => s !== null)
    .sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
}

/** Resuelve un id completo o un prefijo único. Lanza si no existe o es ambiguo. */
export function resolveSession(dir: string, idOrPrefix: string): SessionSummary {
  const all = listSessions(dir);
  const hits = all.filter((s) => s.id === idOrPrefix || s.id.startsWith(idOrPrefix));
  if (hits.length === 0) throw new Error(`No hay ninguna sesión "${idOrPrefix}" en ${dir}.`);
  if (hits.length > 1 && !hits.some((s) => s.id === idOrPrefix))
    throw new Error(`"${idOrPrefix}" es ambiguo: ${hits.map((s) => s.id.slice(0, 8)).join(", ")}.`);
  return hits.find((s) => s.id === idOrPrefix) ?? hits[0]!;
}

/**
 * Un registro `message` de usuario que empieza un run: no lleva tool_result ni son avisos entregados a mitad de run.
 * Incluye los turnos automáticos (los avisos de tareas como prompt).
 */
export const isPrompt = (r: SessionRecord): boolean =>
  r.type === "message" && r.message.role === "user" && !r.notice && !r.message.content.some((b) => b.type === "tool_result");

/** Solo avisos de tareas en segundo plano, sin nada que haya escrito el usuario. */
const onlyNotifications = (m: Message): boolean =>
  m.content.length > 0 && m.content.every((b) => b.type === "text" && b.text.startsWith("<background-notification"));

/** Un prompt que escribió el usuario: los turnos automáticos no cuentan (para `/fork n` y el resumen de la sesión). */
export const isUserPrompt = (r: SessionRecord): boolean => isPrompt(r) && r.type === "message" && !onlyNotifications(r.message);

/**
 * Las tareas en segundo plano de un transcript, con su último estado. Las que no llegaron a terminar se dan por
 * muertas: el proceso del harness murió con ellas dentro. Al retomar, `/tasks` las enseña como terminadas.
 */
export function readTasks(file: string): TaskInfo[] {
  const byId = new Map<string, TaskInfo>();
  for (const r of JsonlSessionStore.readRecords(file)) {
    if (r.type !== "task") continue;
    const at = Date.parse(r.ts);
    const t: TaskInfo = { id: r.id, kind: r.kind, description: r.description, status: r.status, startedAt: byId.get(r.id)?.startedAt ?? at };
    if (r.status !== "running") t.endedAt = at;
    if (r.exitCode !== undefined) t.exitCode = r.exitCode;
    byId.set(r.id, t);
  }
  return [...byId.values()].map((t) => (t.status !== "running" ? t : { ...t, status: "killed", ...(t.kind === "shell" ? { exitCode: null } : {}) }));
}

/**
 * Copia una sesión a otra nueva, que empieza con un `meta` que apunta al origen. El origen no se toca.
 * Con `dropPrompts`, se corta antes de los últimos N prompts del usuario (y de todo lo que vino detrás).
 * Los transcripts de los subagentes no se copian: los registros `subagent` siguen apuntando a los del origen.
 */
export function forkSession(
  dir: string,
  source: string,
  o: { workspace: string; model: string; contextWindow?: number; dropPrompts?: number },
): SessionSummary {
  const sourceId = path.basename(source, ".jsonl");
  let records = JsonlSessionStore.readRecords(source).filter((r) => r.type !== "meta");
  const drop = o.dropPrompts ?? 0;
  if (drop > 0) {
    const prompts = records.flatMap((r, i) => (isUserPrompt(r) ? [i] : []));
    if (drop > prompts.length) throw new Error(`La sesión solo tiene ${prompts.length} prompts.`);
    records = records.slice(0, prompts[prompts.length - drop]);
  }
  if (!records.some((r) => r.type === "message")) throw new Error("No queda ninguna conversación que copiar.");
  const id = randomUUID();
  const file = path.join(dir, `${id}.jsonl`);
  const meta: SessionRecord = {
    type: "meta",
    ts: new Date().toISOString(),
    sessionId: id,
    workspace: o.workspace,
    model: o.model,
    ...(o.contextWindow ? { contextWindow: o.contextWindow } : {}),
    forkedFrom: { sessionId: sourceId, records: records.length },
  };
  mkdirSync(dir, { recursive: true });
  writeFileSync(file, [meta, ...records].map((x) => `${JSON.stringify(x)}\n`).join(""));
  const s = summarizeSession(file);
  if (!s) throw new Error("El fork no tiene conversación.");
  return s;
}

export const RESUME_INTERRUPTED = "Session ended before this tool ran.";

/**
 * Los tool_result que le faltan al último turno, sintéticos: los de todas sus llamadas si se cortó antes de que acabara
 * ninguna, y los de las que no acabaron si se cortó a mitad (un Ctrl+C en una pregunta de permiso, un crash). Las que
 * sí acabaron tienen su resultado en el transcript, porque se escribe al acabar cada una.
 */
export function missingResults(messages: Message[]): ToolResultBlock[] {
  const last = messages.at(-1);
  const at = last?.role === "assistant" ? messages.length - 1 : last?.role === "user" && messages.at(-2)?.role === "assistant" ? messages.length - 2 : -1;
  if (at < 0) return [];
  const answered = new Set(messages[at + 1]?.content.flatMap((b) => (b.type === "tool_result" ? [b.tool_use_id] : [])) ?? []);
  return messages[at]!.content.flatMap((b) =>
    b.type === "tool_use" && !answered.has(b.id) ? [{ type: "tool_result" as const, tool_use_id: b.id, content: RESUME_INTERRUPTED, is_error: true }] : [],
  );
}

/** Deja la conversación lista para continuar: la API rechaza un tool_use sin resultado emparejado. */
export function repairTranscript(messages: Message[]): Message[] {
  const out = messages.map((m) => ({ role: m.role, content: [...m.content] }));
  const missing = missingResults(out);
  if (!missing.length) return out;
  const last = out.at(-1)!;
  if (last.role === "assistant") out.push({ role: "user", content: missing });
  else {
    // Detrás de los resultados que ya había y antes de cualquier otro bloque.
    const i = last.content.findIndex((b) => b.type !== "tool_result");
    last.content.splice(i < 0 ? last.content.length : i, 0, ...missing);
  }
  return out;
}

export class MemorySessionStore implements SessionStore {
  readonly id = "memory";
  readonly records: SessionRecord[] = [];
  append(r: SessionRecord): void {
    this.records.push(r);
  }
}
