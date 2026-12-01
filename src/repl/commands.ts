import type { GetPromptResult } from "@modelcontextprotocol/sdk/types.js";
import { spawn } from "node:child_process";
import type { Harness } from "../index.js";
import type { PermissionMode } from "../policy/engine.js";
import { saveUserModel } from "../policy/settings.js";
import type { CanonicalRequest, ModelInfo, Provider } from "../providers/canonical.js";
import { listSessions } from "../session/jsonl-store.js";
import { type Skill, loadedSkills, renderSkill, renderSkillReference } from "../skills/loader.js";
import { formatAgents, formatSubagentContext } from "../ui/agents.js";
import { formatMcp } from "../ui/mcp.js";
import { formatTasks } from "../ui/tasks.js";
import { type ContextSource, analyzeContext, calibrate, formatContext } from "../ui/context.js";
import { type UsageMeter, compact as compactTokens } from "../ui/footer.js";
import { type ModelsViewOptions, formatModels, modelOptions } from "../ui/models.js";
import { formatResumed, formatSessions, sessionChoices } from "../ui/sessions.js";
import { formatSkills, skillTokens } from "../ui/skills.js";
import type { SlashCommand } from "../ui/slash-menu.js";
import type { Theme } from "../ui/theme.js";

export const MODES = new Set(["default", "acceptEdits", "plan", "bypass"]);

/** Dónde escribe un comando. El REPL de readline separa stdout y stderr; la TUI lo lleva todo al historial. */
export interface CommandOutput {
  /** Respuesta y tablas (stdout). */
  out(text: string): void;
  /** Avisos, estados y errores (stderr). */
  err(text: string): void;
  outTheme: Theme;
  errTheme: Theme;
  width(): number;
}

export interface SelectOption {
  value: string;
  label: string;
  description?: string;
}

/** Una lista para elegir con el teclado. Resuelve con el `value` elegido, o null si se cancela. */
export interface SelectRequest {
  title: string;
  hint?: string;
  options: SelectOption[];
  /** Se marca con ✔ y es la opción inicial. */
  current?: string;
}

export interface ReplContext {
  h: Harness;
  meter: UsageMeter;
  contextWindow(): number;
  io: CommandOutput;
  /** Solo en la TUI. Sin él, los comandos que eligen de una lista piden el valor como argumento. */
  select?(req: SelectRequest): Promise<string | null>;
}

/** Lo que hay que hacer con una línea del REPL después de pasar por los comandos. */
export type LineAction = { kind: "done" } | { kind: "exit" } | { kind: "run"; prompt: string };

export interface Commands {
  list: SlashCommand[];
  builtins: string[];
  /** Recalcula las sesiones del menú de /resume. Al abrir cada prompt, no en cada tecla. */
  refreshSessions(): void;
  handle(line: string, ctx: ReplContext): Promise<LineAction>;
  /** "/pdf rellena x" -> instrucciones de la skill con sus argumentos; null si no es una skill. */
  expandSkill(line: string, ctx: ReplContext): string | null;
  /** `/<servidor>:<prompt> [args]`: el prompt MCP ya resuelto, o null si la línea no es uno. Lanza si el servidor falla. */
  expandMcpPrompt(line: string, ctx: ReplContext): Promise<string | null>;
}

/** Comandos del harness más uno por skill (/nombre [args]). Los del harness tienen prioridad. */
export function createCommands(h: Harness): Commands {
  let sessionMenu: Record<string, string> = {};
  let modelMenu: Record<string, string> = {};
  let catalogRequested = false;
  const catalog = async (): Promise<ModelInfo[]> => {
    const ms = await fetchModels(h.provider);
    modelMenu = Object.fromEntries(modelOptions(ms).map((o) => [o.value, o.description ?? ""]));
    return ms;
  };
  const list: SlashCommand[] = [
    {
      name: "/mode",
      args: "<default|acceptEdits|plan|bypass>",
      description: "muestra o cambia el modo de permisos",
      values: {
        default: "lee libremente; pregunta antes de escribir o ejecutar",
        acceptEdits: "acepta las ediciones dentro del workspace",
        plan: "solo lectura: deniega cualquier escritura",
        bypass: "permite todo salvo las reglas deny",
      },
    },
    {
      name: "/model",
      args: "[id]",
      description: "cambia de modelo (sin id, elige de la lista) y lo guarda por defecto",
      values: () => modelMenu,
    },
    {
      name: "/models",
      args: "[filtro] [--all]",
      description: "lista los modelos del endpoint",
      values: { "--all": "incluye los modelos retirados" },
    },
    { name: "/context", description: "qué ocupa el contexto actual y cuánto" },
    { name: "/skills", description: "lista las skills disponibles" },
    { name: "/agents", description: "tipos de subagente y los que han corrido en esta sesión" },
    { name: "/tasks", description: "tareas en segundo plano de esta sesión" },
    {
      name: "/mcp",
      args: "[servidor] | reconnect <servidor> | login <servidor>",
      description: "servidores MCP y su estado; con nombre, sus tools; reconnect / login (OAuth)",
      values: () => ({
        ...Object.fromEntries(h.mcp.servers().map((s) => [s.name, `${s.status} · ${s.tools.length} tools`])),
        reconnect: "vuelve a conectar un servidor",
        login: "autoriza un servidor HTTP con OAuth (abre el navegador)",
      }),
    },
    {
      name: "/stop",
      args: "<id>",
      description: "para una tarea en segundo plano (el modelo recibe el aviso)",
      values: () => Object.fromEntries(h.tasks.list({ running: true }).map((x) => [x.id, `${x.kind} · ${x.description}`])),
    },
    { name: "/sessions", description: "lista las sesiones de este workspace" },
    {
      name: "/resume",
      args: "<id>",
      description: "continúa otra sesión (busca por id o por el texto del prompt)",
      values: () => sessionMenu,
      prefixValues: true,
    },
    { name: "/fork", args: "[n]", description: "sigue en una copia de la sesión (sin los últimos n prompts)" },
    { name: "/compact", args: "[instrucciones]", description: "resume la conversación para liberar contexto" },
    { name: "/clear", description: "vacía el contexto y empieza una conversación nueva" },
    { name: "/exit", description: "sale del harness" },
  ];
  const builtins = list.map((c) => c.name);
  const skillByCommand = new Map<string, Skill>();
  for (const s of h.skills) {
    if (builtins.includes(`/${s.name}`)) {
      h.warnings.push(`skill ${s.name}: /${s.name} es un comando del harness; solo la puede invocar el modelo.`);
      continue;
    }
    skillByCommand.set(`/${s.name}`, s);
    list.push({ name: `/${s.name}`, args: "[args]", description: `skill · ${s.description}` });
  }

  // Prompts MCP: /<servidor>:<prompt>. Los de los servidores conectados al arrancar.
  for (const p of h.mcp.servers().flatMap((s) => s.prompts)) {
    const args = p.arguments.map((a) => (a.required ? `<${a.name}>` : `[${a.name}]`)).join(" ");
    list.push({ name: `/${p.server}:${p.name}`, ...(args ? { args } : {}), description: `MCP ${p.server} · ${p.description ?? "prompt"}` });
  }

  const expandMcpPrompt = async (line: string, { io }: ReplContext): Promise<string | null> => {
    const m = /^\/([\w-]+):(\S+)(?:\s+([\s\S]*))?$/.exec(line.trim());
    if (!m) return null;
    const [, server, name, rest = ""] = m;
    const prompt = h.mcp.servers().find((s) => s.name === server)?.prompts.find((p) => p.name === name);
    if (!prompt) return null;
    const args = mcpPromptArgs(prompt.arguments, rest);
    const missing = prompt.arguments.filter((a) => a.required && !args[a.name]).map((a) => a.name);
    if (missing.length) throw new Error(`/${server}:${name}: faltan argumentos: ${missing.join(", ")}`);
    io.err(`${io.errTheme.warn("⚡")} ${io.errTheme.tool("MCP prompt")} ${io.errTheme.accent(`${server}:${name}`)}\n`);
    return mcpPromptText(await h.mcp.getPrompt(server!, name!, args));
  };

  const expandSkill = (line: string, { io }: ReplContext): string | null => {
    const [cmd = "", ...args] = line.split(/\s+/);
    const skill = skillByCommand.get(cmd);
    if (!skill) return null;
    const err = io.errTheme;
    // Ya cargada: el cuerpo sigue en el contexto, basta con una referencia y los argumentos.
    const loaded = loadedSkills(h.agent.messages).has(skill.name);
    const note = loaded ? "ya cargada · solo argumentos" : `${compactTokens(skillTokens(skill))} tokens`;
    io.err(`${err.warn("⚡")} ${err.tool("Skill")} ${err.accent(skill.name)} ${err.muted(`· ${note}`)}\n`);
    return loaded ? renderSkillReference(skill, args.join(" ")) : renderSkill(skill, args.join(" "));
  };

  const handle = async (line: string, ctx: ReplContext): Promise<LineAction> => {
    const { io, meter } = ctx;
    const out = io.outTheme;
    const err = io.errTheme;
    const words = line.split(/\s+/);
    const cmd = words[0];
    const fail = (e: unknown) => io.err(`${err.error(`error: ${e instanceof Error ? e.message : String(e)}`)}\n`);

    if (line === "/exit" || line === "/quit") return { kind: "exit" };
    switch (cmd) {
      case "/mode": {
        const m = words[1];
        if (m && MODES.has(m)) h.policy.setMode(m as PermissionMode);
        if (m && !MODES.has(m)) io.err(`${err.warn(`modo desconocido: ${m}`)}\n`);
        io.err(`${err.muted("modo:")} ${err.accent(h.policy.mode)}\n`);
        return { kind: "done" };
      }
      case "/models": {
        const args = words.slice(1);
        const filter = args.find((a) => !a.startsWith("--"));
        const view: ModelsViewOptions = { current: h.model, all: args.includes("--all"), ...(filter ? { filter } : {}) };
        try {
          io.out(formatModels(await catalog(), view, out));
        } catch (e) {
          fail(e);
        }
        return { kind: "done" };
      }
      case "/model": {
        let models: ModelInfo[] | null = null;
        try {
          models = await catalog();
        } catch (e) {
          // Sin catálogo se puede cambiar igual, a ciegas: el id se usa tal cual.
          if (!words[1]) {
            fail(e);
            return { kind: "done" };
          }
        }
        let id = words[1] ?? null;
        if (!id && models) {
          if (!ctx.select) {
            io.out(formatModels(models, { current: h.model }, out));
            io.err(`${err.muted("Uso:")} ${err.code("/model <id>")}\n`);
            return { kind: "done" };
          }
          id = await ctx.select({
            title: "Elige modelo",
            hint: "Se usa desde el siguiente mensaje y queda como defecto para las sesiones nuevas.",
            options: modelOptions(models),
            current: h.model,
          });
          if (!id) {
            io.err(`${err.muted("modelo sin cambios:")} ${err.accent(h.model)}\n`);
            return { kind: "done" };
          }
        }
        if (!id) return { kind: "done" };
        const info = models?.find((m) => m.id === id);
        if (models && !info) io.err(`${err.warn(`${id} no aparece en el catálogo del endpoint: se usa tal cual (puede ser un alias del gateway).`)}\n`);
        try {
          h.setModel(id, info);
        } catch (e) {
          fail(e);
          return { kind: "done" };
        }
        let saved = "";
        try {
          const r = saveUserModel(h.workspace, id);
          saved = err.muted(` · defecto en ${r.file}`);
          if (r.overriddenBy) saved += `\n${err.warn(`! ${r.overriddenBy} fija otro modelo y manda en este workspace.`)}`;
        } catch (e) {
          saved = `\n${err.warn(`! no se pudo guardar como defecto: ${e instanceof Error ? e.message : String(e)}`)}`;
        }
        io.err(`${err.ok("✓")} ${err.muted("modelo:")} ${err.accent(id)}${saved}\n`);
        return { kind: "done" };
      }
      case "/clear": {
        const previous = h.clear();
        meter.reset(h.session.id);
        io.err(
          previous
            ? `${err.ok("✓")} ${err.muted("contexto vacío · sesión nueva")} ${err.accent(h.session.id.slice(0, 8))}${err.muted(` · la anterior sigue disponible:`)} ${err.code(`/resume ${previous.slice(0, 8)}`)}\n`
            : `${err.muted("el contexto ya estaba vacío")}\n`,
        );
        return { kind: "done" };
      }
      case "/compact": {
        io.err(`${err.muted("compactando…")}\n`);
        try {
          const usage = await h.agent.compact(undefined, words.slice(1).join(" ") || undefined);
          if (!usage) io.err(`${err.muted("no hay nada que compactar")}\n`);
        } catch (e) {
          fail(e);
        }
        return { kind: "done" };
      }
      case "/context": {
        const req = h.agent.buildRequest();
        let breakdown = analyzeContext(req, h.workspace);
        // Total real si el endpoint lo da (count_tokens); si no, el medido en el último turno; si no, estimado.
        let source: ContextSource = "estimado";
        const exact = await countWithTimeout(h.provider, req, 5_000);
        if (exact) {
          breakdown = calibrate(breakdown, exact);
          source = "count_tokens";
          // La línea de estado y el pie pasan a mostrar el mismo total exacto.
          meter.session.contextTokens = exact;
        } else if (meter.session.contextTokens) {
          breakdown = calibrate(breakdown, meter.session.contextTokens);
          source = "último turno";
        }
        io.out(formatContext(breakdown, { model: h.model, contextWindow: ctx.contextWindow(), source, width: io.width() }, out));
        io.out(formatSubagentContext(h.subagentRuns, out));
        return { kind: "done" };
      }
      case "/agents": {
        const view = {
          width: io.width(),
          workspace: h.workspace,
          mode: h.policy.mode,
          model: h.model,
          tools: h.agent.buildRequest().tools.map((x) => x.name),
          running: h.tasks.list({ running: true }).filter((x) => x.kind === "agent"),
        };
        io.out(formatAgents(h.agents, h.subagentRuns, view, out));
        return { kind: "done" };
      }
      case "/mcp": {
        if (words[1] === "login") {
          const name = words[2];
          const oauth = h.mcp.servers().filter((s) => s.config.type === "http" && s.config.oauth);
          if (!name || !oauth.some((s) => s.name === name)) {
            io.err(`${err.error(`Uso: /mcp login <servidor> (${oauth.map((s) => s.name).join(", ") || "ningún servidor usa OAuth"})`)}\n`);
            return { kind: "done" };
          }
          try {
            await h.mcp.login(name, (url) => {
              io.err(`${err.muted("Abre esta URL para autorizar (se intenta abrir el navegador):")}\n  ${err.accent(url.href)}\n`);
              openInBrowser(url.href);
            });
          } catch (e) {
            fail(e);
          }
          io.out(formatMcp(h.mcp.servers(), { server: name, width: io.width() }, out));
          return { kind: "done" };
        }
        if (words[1] === "reconnect") {
          const name = words[2];
          if (!name || !h.mcp.servers().some((s) => s.name === name)) {
            io.err(`${err.error(`Uso: /mcp reconnect <servidor> (${h.mcp.servers().map((s) => s.name).join(", ") || "no hay servidores"})`)}\n`);
            return { kind: "done" };
          }
          io.err(`${err.muted(`Reconectando ${name}…`)}\n`);
          await h.mcp.reconnect(name);
          io.out(formatMcp(h.mcp.servers(), { server: name, width: io.width() }, out));
          return { kind: "done" };
        }
        io.out(formatMcp(h.mcp.servers(), { ...(words[1] ? { server: words[1] } : {}), width: io.width() }, out));
        return { kind: "done" };
      }
      case "/tasks":
        io.out(formatTasks(h.tasks.list(), { width: io.width() }, out));
        return { kind: "done" };
      case "/stop": {
        // Se acepta el id tal cual o con el prefijo que muestra la interfaz (shell·1a2b3c4d).
        const id = words[1]?.replace(/^\w+·/, "");
        const running = h.tasks.list({ running: true });
        if (!id) {
          io.err(`${err.warn("Uso: /stop <id>")}\n`);
          if (running.length) io.out(formatTasks(running, { width: io.width() }, out));
          return { kind: "done" };
        }
        const task = h.tasks.get(id);
        if (!task) io.err(`${err.warn(`no hay ninguna tarea ${id}`)}\n`);
        else if (task.status !== "running") io.err(`${err.muted(`${task.kind}·${id} ya había terminado`)}\n`);
        else {
          await h.tasks.kill(id, { reason: "Stopped by the user.", quiet: true });
          io.err(`${err.warn("■")} ${err.muted(`${task.kind}·${id} parada`)}\n`);
        }
        return { kind: "done" };
      }
      case "/skills":
        io.out(formatSkills(h.skills, { width: io.width(), workspace: h.workspace }, out));
        return { kind: "done" };
      case "/sessions":
        io.out(formatSessions(listSessions(h.sessionsDir), { current: h.session.id, width: io.width() }, out));
        return { kind: "done" };
      case "/fork": {
        const n = words[1] ? Number(words[1]) : 0;
        if (!Number.isInteger(n) || n < 0) {
          io.err(`${err.warn("Uso: /fork [n] · n = prompts del final que no se copian")}\n`);
          return { kind: "done" };
        }
        try {
          const s = h.fork(n);
          meter.seed(s);
          io.err(formatResumed(s, h.agent.messages, err, io.width()));
        } catch (e) {
          fail(e);
        }
        return { kind: "done" };
      }
      case "/resume": {
        const id = words[1];
        if (!id) {
          io.err(`${err.warn("Uso: /resume <id>")}\n`);
          io.out(formatSessions(listSessions(h.sessionsDir), { current: h.session.id, width: io.width() }, out));
          return { kind: "done" };
        }
        try {
          const s = h.resume(id);
          meter.seed(s);
          io.err(formatResumed(s, h.agent.messages, err, io.width()));
        } catch (e) {
          fail(e);
        }
        return { kind: "done" };
      }
    }
    try {
      const mcpPrompt = await expandMcpPrompt(line, ctx);
      if (mcpPrompt) return { kind: "run", prompt: mcpPrompt };
    } catch (e) {
      fail(e);
      return { kind: "done" };
    }
    const skillPrompt = expandSkill(line, ctx);
    if (skillPrompt) return { kind: "run", prompt: skillPrompt };
    if (cmd?.startsWith("/") && !cmd.includes("/", 1)) {
      io.err(
        `${err.error(`comando desconocido: ${cmd}`)}${err.muted(". Disponibles: ")}${builtins.map((c) => err.accent(c)).join(err.muted(", "))}${skillByCommand.size ? err.muted(" y las skills (/skills)") : ""}\n`,
      );
      return { kind: "done" };
    }
    return { kind: "run", prompt: line };
  };

  return {
    list,
    builtins,
    refreshSessions: () => {
      sessionMenu = sessionChoices(listSessions(h.sessionsDir), h.session.id);
      // El menú de /model sale del catálogo: se pide una vez, en segundo plano.
      if (!catalogRequested && h.provider.listModels) {
        catalogRequested = true;
        catalog().catch(() => undefined);
      }
    },
    handle,
    expandSkill,
    expandMcpPrompt,
  };
}

/** count_tokens si el provider lo implementa y responde a tiempo; null si no (gateways que no lo soportan). */
async function countWithTimeout(p: Provider, req: CanonicalRequest, ms: number): Promise<number | null> {
  if (!p.countTokens) return null;
  let timer: NodeJS.Timeout | undefined;
  const timeout = new Promise<null>((r) => (timer = setTimeout(() => r(null), ms)));
  try {
    return await Promise.race([p.countTokens(req).catch(() => null), timeout]);
  } finally {
    clearTimeout(timer);
  }
}

export async function fetchModels(p: Provider) {
  if (!p.listModels) throw new Error(`El provider "${p.id}" no permite listar modelos.`);
  return p.listModels(AbortSignal.timeout(15_000));
}

/**
 * Argumentos de un prompt MCP desde la línea: `clave=valor` por nombre; el resto, por posición en el orden en que el
 * servidor los declara, y el último se queda con lo que sobre (para poder pasar frases).
 */
export function mcpPromptArgs(declared: { name: string }[], rest: string): Record<string, string> {
  const out: Record<string, string> = {};
  const positional: string[] = [];
  for (const w of rest.split(/\s+/).filter(Boolean)) {
    const kv = /^([\w-]+)=(.*)$/.exec(w);
    if (kv && declared.some((d) => d.name === kv[1])) out[kv[1]!] = kv[2]!;
    else positional.push(w);
  }
  const free = declared.filter((d) => !(d.name in out));
  free.forEach((d, i) => {
    const v = i === free.length - 1 ? positional.slice(i).join(" ") : positional[i];
    if (v) out[d.name] = v;
  });
  return out;
}

/** Los mensajes de un prompt MCP como un único prompt de texto. Si hay respuestas del asistente, se marcan. */
export function mcpPromptText(r: GetPromptResult): string {
  const multi = r.messages.some((m) => m.role === "assistant");
  return r.messages
    .map((m) => {
      const c = m.content;
      const text = c.type === "text" ? c.text : c.type === "resource" && "text" in c.resource ? c.resource.text : `[${c.type}: not shown]`;
      return multi ? `[${m.role}]\n${text}` : text;
    })
    .join("\n\n");
}

/** Abre una URL en el navegador del sistema, sin esperar ni fallar: la URL ya se ha mostrado. */
function openInBrowser(url: string): void {
  const cmd = process.platform === "darwin" ? "open" : process.platform === "win32" ? "explorer" : "xdg-open";
  try {
    spawn(cmd, [url], { stdio: "ignore", detached: true }).on("error", () => {}).unref();
  } catch {
    // sin navegador: el usuario copia la URL
  }
}
