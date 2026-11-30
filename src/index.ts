import { randomUUID } from "node:crypto";
import { mkdirSync, realpathSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { type AgentDefinition, loadAgents, mcpToolAllowed, toolsFor } from "./agents/loader.js";
import { Semaphore, type SubagentRun } from "./agents/runs.js";
import { Agent, type AgentConfig, type AgentDeps, ApprovalLock, type Approver, type RunResult, defaultAgentConfig, denyAllApprover } from "./core/loop.js";
import { BackgroundTasks, type TaskInfo, type TaskNotification, notificationBlocks } from "./core/background.js";
import { BashParser } from "./policy/bash-parser.js";
import { type PermissionMode, PolicyEngine, type RuleSet, emptyRules, narrowMode } from "./policy/engine.js";
import { type SandboxChoice, defaultHiddenPaths, detectSandbox } from "./policy/sandbox/index.js";
import { type AgentRef, EventBus } from "./core/events.js";
import { SYSTEM_PROMPT, buildSystemPrompt } from "./context/instructions.js";
import { estimateText } from "./context/manager.js";
import { DEFAULT_CONTEXT_WINDOW, OpenAIProvider } from "./providers/openai.js";
import { AnthropicProvider } from "./providers/anthropic.js";
import type { Block, Message, ModelInfo, Provider, ToolSpec } from "./providers/canonical.js";
import { ToolRegistry } from "./tools/registry.js";
import { type SubagentRequest, createAgentTool } from "./tools/agent.js";
import { type Tool, toolSpec } from "./tools/types.js";
import { BackgroundShells, BashSession, createBashOutputTool, createBashTool, createKillShellTool } from "./tools/bash.js";
import { editTool } from "./tools/edit.js";
import { readTool } from "./tools/read.js";
import { globTool, grepTool } from "./tools/search.js";
import { writeTool } from "./tools/write.js";
import { TOOL_SEARCH, createToolSearchTool } from "./tools/tool-search.js";
import { type Skill, loadSkills, loadedSkills, skillCatalog, skillRoots } from "./skills/loader.js";
import { createSkillTool } from "./tools/skill.js";
import { HookRunner } from "./hooks/runner.js";
import { type McpConfigOptions, loadMcpConfig } from "./mcp/config.js";
import { McpManager } from "./mcp/manager.js";
import { createMcpTools, isMcpToolName, mcpServerOf, replayMcpTools } from "./tools/mcp.js";
import type { HookConfig, LoadedSettings, ProviderSettings, ProviderType } from "./policy/settings.js";
import type { StartupCounts } from "./ui/startup.js";
import {
  JsonlSessionStore,
  MemorySessionStore,
  type SessionRecord,
  type SessionStore,
  type SessionSummary,
  forkSession,
  listSessions,
  missingResults,
  readTasks,
  repairTranscript,
  resolveSession,
  sessionsDirOf,
  sessionsRoot,
  subagentsDir,
} from "./session/jsonl-store.js";

export const DEFAULT_MODEL = "qwen2.5:7b";
export const DEFAULT_BASE_URL = "http://localhost:11434/v1";
/** Subagentes corriendo a la vez como mucho; los demás esperan turno. */
export const MAX_CONCURRENT_SUBAGENTS = 4;
/** Turnos por defecto de un subagente cuyo tipo no fija maxTurns. */
const SUBAGENT_MAX_TURNS = 50;
/** Rondas de followUp por defecto: cada una es un run más con los avisos que hayan llegado. */
export const MAX_FOLLOW_UP_ROUNDS = 5;
/** Lo que followUp espera, como mucho, a que llegue el siguiente aviso. */
export const FOLLOW_UP_WAIT_MS = 10 * 60_000;

/** La carpeta del harness en el home: sesiones, settings de usuario, skills y subagentes de usuario, credenciales MCP. */
export const harnessHome = (): string => path.join(os.homedir(), ".harness");

export interface HarnessOptions {
  /** Directorio sobre el que trabaja el harness. Fuera de él, el motor de permisos pregunta. */
  workspace?: string;
  /** `default` pregunta antes de escribir; `acceptEdits` escribe dentro del workspace; `bypass` no pregunta. */
  permissionMode?: PermissionMode;
  // Reglas `allow`, `ask` y `deny`, por ejemplo `Edit(src/**)` o `Bash(npm run *)`. `deny` gana siempre.
  /** Las de `.harness/settings.json` del proyecto. */
  rules?: Partial<RuleSet>;
  /** Las de `--allow` y `--deny`: el registro `approval` las distingue de las de settings. */
  flagRules?: Partial<RuleSet>;
  /**
   * Lo demás de los settings (`loadSettings`): las reglas y el modelo de la capa de usuario, el proveedor,
   * `mcp.readOnly`, la carga diferida de MCP y los directorios adicionales. Sin él, como si no hubiera settings.
   */
  settings?: LoadedSettings;
  /** Sandbox de los comandos: `auto` (bwrap en Linux, sandbox-exec en macOS), uno concreto o `none`. */
  sandbox?: SandboxChoice;
  /** Red dentro del sandbox: `host` (la del usuario) o `none` (sin red). */
  network?: "none" | "host";
  /** Hooks PreToolUse y PostToolUse (el bloque `hooks` de los settings). Corren dentro del sandbox. */
  hooks?: HookConfig;
  /** false: sin servidores MCP. Si no, `--mcp-config` y `--strict-mcp-config`. */
  mcp?: boolean | McpConfigOptions;
  /** false: sin skills. */
  skills?: boolean;
  /** false quita la tool Agent: sin subagentes (`--no-agents`). */
  agents?: boolean;
  /** Quién responde cuando el motor pregunta. Sin él, nadie: se deniega como `unattended`. Fallar cerrado. */
  approver?: Approver;
  /** Sobrescribe settings y $HARNESS_MODEL. */
  model?: string;
  /** Sobrescribe settings y $OPENAI_BASE_URL (o $ANTHROPIC_BASE_URL). Con chat completions, debe incluir `/v1`. */
  baseURL?: string;
  /** Protocolo del endpoint: `openai` (chat completions: Ollama, vLLM...) o `anthropic`. Sobrescribe settings y $HARNESS_PROVIDER. */
  providerType?: ProviderType;
  /** Sustituye al modelo real: los tests inyectan un proveedor simulado. */
  provider?: Provider;
  config?: Partial<AgentConfig>;
  /** Transcript. Sin él, uno nuevo en `~/.harness/sessions/<clave del workspace>/` (o el que se retoma). */
  session?: SessionStore;
  /** Id (o prefijo) de una sesión de este workspace a continuar (`--resume`). Se ignora si se pasa `session`. */
  resume?: string;
  /** Continúa la sesión más reciente de este workspace (`--continue`). */
  continueLatest?: boolean;
  /** Con `resume` o `continueLatest`: continúa en una copia de la sesión (fork) en lugar de en su fichero. */
  forkSession?: boolean;
  /** Replay: las tools MCP grabadas en el `meta`, en lugar de las de los servidores (que no se conectan). */
  mcpTools?: ToolSpec[];
  /** Replay: ejecutor de tools del principal en lugar de permisos + ejecución. */
  toolExecutor?: AgentDeps["toolExecutor"];
  /** Replay: sustituye la bandeja de avisos de tareas del principal. */
  notifications?: AgentDeps["notifications"];
}

export interface Harness {
  agent: Agent;
  provider: Provider;
  bus: EventBus;
  registry: ToolRegistry;
  policy: PolicyEngine;
  bash: BashSession;
  /** Comandos y subagentes en segundo plano. */
  tasks: BackgroundTasks;
  /** Skills del proyecto y de usuario. */
  skills: Skill[];
  /** Servidores MCP, ya conectados (o fallidos). */
  mcp: McpManager;
  /** Tipos de subagente (integrados, de usuario y del proyecto). Vacío si están desactivados. */
  agents: AgentDefinition[];
  /** Subagentes que han terminado en esta sesión, en orden. Se vacía con clear(), resume() y fork(). */
  subagentRuns: SubagentRun[];
  /** Transcript en curso: cambia con resume(), fork() y clear(). */
  session: SessionStore;
  /** La sesión continuada al arrancar (`--resume` / `--continue`), si la hay. */
  resumed: SessionSummary | null;
  /** Directorio de los transcripts de este workspace. */
  sessionsDir: string;
  workspace: string;
  model: string;
  /** El endpoint del modelo. */
  endpoint: string;
  /** Cuántos elementos se han cargado por tipo, para el resumen de arranque de la interfaz. */
  startup: StartupCounts;
  /** Avisos de arranque (por ejemplo, que se asume la ventana por defecto o que no hay sandbox). */
  warnings: string[];
  /** true si la ventana viene de `--context-window` o de settings: `/model` no la cambia. */
  contextWindowConfigured: boolean;
  /**
   * Cambia el modelo del principal (y el que heredan los subagentes) desde la siguiente petición, y lo deja en el
   * transcript con un `meta` nuevo. Si la ventana no está fijada, toma la del catálogo o, sin ella, la del adaptador.
   */
  setModel(id: string, info?: ModelInfo): void;
  /** Continúa otra sesión de este workspace: carga su conversación y el transcript sigue en su fichero. */
  resume(idOrPrefix: string): SessionSummary;
  /** Sigue en una copia de la sesión actual, sin sus últimos `dropPrompts` prompts. El original no cambia. */
  fork(dropPrompts?: number): SessionSummary;
  /** Conversación nueva en una sesión nueva. Devuelve el id de la que se deja (o null si estaba vacía). */
  clear(): string | null;
  /** Fin del run: mata los comandos en segundo plano que sigan corriendo y avisa por el bus. Devuelve los que mató. */
  endRun(): Promise<TaskInfo[]>;
  /**
   * Sin interfaz, después del run: mientras queden subagentes en segundo plano (o sus avisos sin entregar), espera al
   * siguiente aviso y hace otro run con los avisos como prompt, hasta `maxRounds`. Lo que siga pendiente al agotar las
   * rondas, o tras `waitMs` sin que llegue ningún aviso, se mata con un aviso. Devuelve el último run de estas rondas,
   * o null si no hizo falta ninguno.
   */
  followUp(
    run: (prompt: Block[]) => Promise<RunResult>,
    o?: { maxRounds?: number; waitMs?: number; onWait?: (pending: TaskInfo[]) => void; onRound?: (notifications: TaskNotification[]) => void },
  ): Promise<RunResult | null>;
  dispose(): void;
}

export { SYSTEM_PROMPT };

export async function createHarness(o: HarnessOptions = {}): Promise<Harness> {
  const resolved = path.resolve(o.workspace ?? process.cwd());
  // El motor compara rutas ya resueltas con `realpath`, así que el workspace también lo está.
  const workspace = realpathSync(resolved);
  const settings = o.settings;
  let model = o.model ?? settings?.model ?? process.env.HARNESS_MODEL ?? DEFAULT_MODEL;
  const warnings: string[] = [];
  const providerType = resolveProviderType(o.providerType, settings?.provider, warnings);
  const providerSettings: ProviderSettings = { ...settings?.provider, type: providerType };
  const endpoint = o.baseURL ?? providerSettings.baseURL ?? defaultEndpoint(providerType);
  const provider = o.provider ?? createProvider(providerSettings, endpoint, warnings);
  const fixedWindow = !!(o.config?.contextWindow || providerSettings.contextWindow);
  if (!o.provider && !fixedWindow && providerType === "openai") {
    warnings.push(
      `La ventana de contexto no está fijada: se asumen ${DEFAULT_CONTEXT_WINDOW} tokens. Indícala con --context-window; ` +
        "un servidor con menos ventana recorta la conversación sin avisar.",
    );
  }

  // `~/.harness` y la raíz de las sesiones existen antes que cualquier sandbox: bwrap solo tapa las rutas ocultas que
  // ya existen, y Bash puede arrancar antes del primer mensaje. El fichero de la sesión no se crea hasta entonces.
  mkdirSync(sessionsRoot(), { recursive: true });

  // El sandbox se elige y se comprueba al arrancar: si no funciona, se avisa y los comandos corren sin él.
  const { sandbox, warning } = detectSandbox(o.sandbox ?? "auto");
  if (warning) warnings.push(warning);
  const network = o.network ?? "host";
  const bash = new BashSession({ workspace, sandbox, network, hiddenPaths: defaultHiddenPaths() });

  // Skills: el catálogo (nombre y descripción) va al system prompt; el cuerpo, solo cuando el modelo la invoca.
  const loaded = o.skills === false ? { skills: [], warnings: [] } : loadSkills(workspace);
  const skills = loaded.skills;
  warnings.push(...loaded.warnings);

  const bus = new EventBus();
  const tasks = new BackgroundTasks({ bus });
  /**
   * Las tools de un agente. Cada agente (principal o subagente) tiene su propia BashSession, porque el cwd y el
   * entorno persisten entre llamadas, y su propia tool Skill, que mira si la skill ya está en *su* conversación.
   * Solo el principal lanza comandos en segundo plano (`shells`): la BashSession de un subagente muere con él.
   */
  const hasSkillTool = skills.some((s) => s.modelInvocable);
  const toolsOf = (sh: BashSession, visible: () => Message[], only?: string[], shells?: BackgroundShells): Tool[] =>
    [
      readTool,
      globTool,
      grepTool,
      writeTool,
      editTool,
      createBashTool(sh, shells),
      ...(shells ? [createBashOutputTool(shells), createKillShellTool(shells)] : []),
      // «Cargada» es lo que el modelo aún ve: si la limpieza quitó el cuerpo, se vuelve a dar entero.
      ...(hasSkillTool ? [createSkillTool(skills, (n) => loadedSkills(visible()).has(n))] : []),
    ].filter((t) => !only || only.includes(t.name)) as Tool[];
  // `main` se crea más abajo: el callback solo se usa al ejecutar la tool.
  const registry = new ToolRegistry().register(...toolsOf(bash, () => main.visibleMessages, undefined, new BackgroundShells(bash, tasks)));
  // Lo que un subagente puede recibir: las tools propias del principal (sin las MCP, que se filtran aparte).
  const baseTools = registry.names();

  // MCP: los servidores de `.mcp.json` son código del repositorio que se ejecuta al arrancar, dentro del mismo sandbox
  // que Bash (la interfaz dice cuáles y con qué sandbox). Sus tools van detrás de las propias.
  const mcpConfig =
    o.mcp === false || o.mcpTools ? { servers: [], warnings: [] } : loadMcpConfig(workspace, typeof o.mcp === "object" ? o.mcp : {});
  warnings.push(...mcpConfig.warnings);
  const mcp = new McpManager(mcpConfig.servers, { workspace, sandbox, hiddenPaths: defaultHiddenPaths(), network });
  await mcp.connectAll();
  for (const s of mcp.servers()) if (s.status === "failed") warnings.push(`MCP server "${s.name}" failed to connect: ${s.error}`);
  registry.register(...(o.mcpTools ? replayMcpTools(o.mcpTools) : createMcpTools(mcp, warnings)));

  const policy = new PolicyEngine(
    {
      workspace,
      mode: o.permissionMode ?? "default",
      rules: { ...emptyRules(), ...o.rules },
      ...(settings ? { userRules: settings.userRules } : {}),
      ...(o.flagRules ? { flagRules: o.flagRules } : {}),
      harnessHome: realpathSync(harnessHome()),
      additionalDirs: settings?.additionalDirs ?? [],
      readDirs: skillRoots(workspace).map((r) => r.dir),
      mcpReadOnly: settings?.mcpReadOnly ?? [],
    },
    await BashParser.create(),
  );
  // Los hooks corren dentro del mismo sandbox que Bash: escritura solo en el workspace, sin credenciales y con la misma red.
  const hooks = new HookRunner(o.hooks ?? {}, {
    cwd: workspace,
    writablePaths: [workspace],
    hiddenPaths: defaultHiddenPaths(),
    network,
    sandbox,
  });
  const catalog = skillCatalog(skills);
  const approver = o.approver ?? denyAllApprover;
  const approvalLock = new ApprovalLock();
  const config = { ...defaultAgentConfig(model), ...o.config };
  const initialWindow = config.contextWindow ?? provider.capabilities.contextWindow;

  // Sesión: una nueva, la más reciente (--continue) o una concreta (--resume), y con --fork-session, una copia.
  const sessionsDir = sessionsDirOf(workspace);
  let resumed: SessionSummary | null = null;
  if (!o.session && o.resume) resumed = resolveSession(sessionsDir, o.resume);
  else if (!o.session && o.continueLatest) {
    resumed = listSessions(sessionsDir)[0] ?? null;
    if (!resumed) warnings.push("No previous session in this workspace: starting a new one.");
  }
  if (resumed && o.forkSession) resumed = forkSession(sessionsDir, resumed.file, { workspace, model, contextWindow: initialWindow });
  else if (o.forkSession && !o.session && !o.resume && !o.continueLatest) warnings.push("--fork-session needs --continue or --resume: ignored.");
  const session = o.session ?? new JsonlSessionStore(sessionsDir, resumed?.id);

  // Subagentes: tipos integrados, de usuario y del proyecto. La tool Agent solo la tiene el agente principal.
  const agentsLoaded = o.agents === false ? { agents: [], warnings: [] } : loadAgents(workspace, baseTools);
  const agents = agentsLoaded.agents;
  warnings.push(...agentsLoaded.warnings);
  const subagentRuns: SubagentRun[] = [];
  const slots = new Semaphore(MAX_CONCURRENT_SUBAGENTS);

  /**
   * Un subagente es otro Agent con el mismo bucle: su conversación, sus tools, su política (más restrictiva o igual)
   * y su BashSession. Al principal solo vuelve lo que devuelva `run`, y de eso la tool Agent solo pasa el informe.
   */
  const spawn = async (req: SubagentRequest): Promise<RunResult> => {
    const { def } = req;
    const release = await slots.acquire();
    const uuid = randomUUID();
    const ref: AgentRef = req.background ? { id: req.background.id, type: def.name, background: true } : { id: uuid.slice(0, 8), type: def.name };
    const childModel = def.model ?? model;
    // Cada subagente, su transcript: en `<sesión>/agents/`, con la sesión que lo lanzó. Sus decisiones van ahí.
    const parentSession = harness.session;
    const store: SessionStore =
      parentSession instanceof JsonlSessionStore ? new JsonlSessionStore(subagentsDir(sessionsDir, parentSession.id), uuid) : new MemorySessionStore();
    store.append({ type: "meta", ts: new Date().toISOString(), sessionId: uuid, workspace, model: childModel, parentSessionId: parentSession.id, agentType: def.name });
    const childBash = new BashSession({ workspace, sandbox, network, hiddenPaths: defaultHiddenPaths() });
    const toolNames = toolsFor(def, baseTools);
    const childPolicy = policy.derive(def.mode);
    // Las MCP comparten las conexiones del principal. En plan, solo las de `mcp.readOnly`: las demás se denegarían igual.
    const childMcp = createMcpTools(mcp, []).filter((t) => {
      // ListMcpResources y ReadMcpResource solo leen: van a todos.
      if (!t.name.startsWith("mcp__")) return true;
      const server = mcpServerOf(t.name);
      return mcpToolAllowed(def, t.name, server) && (childPolicy.mode !== "plan" || childPolicy.isMcpReadOnly(t.name, server));
    });
    const childRegistry = new ToolRegistry().register(...toolsOf(childBash, () => child.visibleMessages, toolNames), ...childMcp);
    const child: Agent = new Agent(
      {
        provider,
        registry: childRegistry,
        bus: bus.child(ref),
        workspace,
        system: buildSystemPrompt({ workspace, skillCatalog: toolNames.includes("Skill") ? catalog : null, extra: subagentInstructions(def) }),
        policy: childPolicy,
        approver,
        approvalLock,
        ref,
        hooks,
        session: store,
      },
      {
        ...config,
        model: childModel,
        // La ventana es la del principal ahora: la misma del servidor, también después de un /model.
        contextWindow: main.contextWindow,
        maxTurns: Math.min(def.maxTurns ?? SUBAGENT_MAX_TURNS, config.maxTurns),
        maxToolCalls: Math.min(200, config.maxToolCalls),
      },
    );

    const t0 = Date.now();
    const bg = req.background ? { background: true as const } : {};
    bus.emit({ t: "subagent_start", id: ref.id, type: def.name, description: req.description, toolUseId: req.callId, ...bg });
    let r: RunResult;
    try {
      r = await child.run(req.prompt, req.signal);
    } finally {
      childBash.dispose();
      release();
    }
    const durationMs = Date.now() - t0;
    const file = store instanceof JsonlSessionStore ? store.file : undefined;
    subagentRuns.push({
      id: ref.id,
      type: def.name,
      description: req.description,
      reason: r.reason,
      turns: r.turns,
      toolCalls: r.toolCalls,
      usage: r.usage,
      durationMs,
      peakContext: r.peakContext,
      reportTokens: Math.ceil(r.text.length / 4),
      ...(file ? { transcript: file } : {}),
    });
    parentSession.append({
      type: "subagent",
      ts: new Date().toISOString(),
      id: uuid,
      agentType: def.name,
      description: req.description,
      reason: r.reason,
      turns: r.turns,
      usage: r.usage,
      ...(file ? { file } : {}),
    });
    bus.emit({
      t: "subagent_end",
      id: ref.id,
      type: def.name,
      toolUseId: req.callId,
      reason: r.reason,
      usage: r.usage,
      turns: r.turns,
      toolCalls: r.toolCalls,
      durationMs,
      peakContext: r.peakContext,
      ...bg,
    });
    return r;
  };

  if (agents.length)
    registry.register(createAgentTool(agents, { spawn, isReadOnly: (def) => narrowMode(policy.mode, def.mode) === "plan", tasks }));

  const main: Agent = new Agent(
    {
      provider,
      registry,
      bus,
      workspace,
      system: buildSystemPrompt({ workspace, skillCatalog: catalog }),
      policy,
      approver,
      approvalLock,
      notifications: o.notifications ?? { drain: () => notificationBlocks(tasks.drain()) },
      hooks,
      session,
      ...(o.toolExecutor ? { toolExecutor: o.toolExecutor } : {}),
    },
    config,
  );

  /**
   * El `meta` del principal, con el modelo y la ventana de ahora: en cada arranque (retomar no los hereda), con cada
   * `/model` y al cambiar de sesión. Lo de MCP va para que el replay pueda reconstruir las tools sin conectar.
   */
  const mainMeta = (sessionId: string): SessionRecord => {
    const servers = mcp.servers();
    const mcpTools = registry.specs().filter((t) => isMcpToolName(t.name));
    return {
      type: "meta",
      ts: new Date().toISOString(),
      sessionId,
      workspace,
      model,
      contextWindow: main.contextWindow,
      ...(servers.length || mcpTools.length
        ? { mcp: { servers: servers.map((x) => ({ name: x.name, status: x.status, transport: x.config.type, tools: x.tools.length })), tools: mcpTools } }
        : {}),
    };
  };

  // Carga diferida: si las definiciones MCP ocupan mucho de la ventana, el modelo solo ve sus nombres (en ToolSearch)
  // y pide los schemas que necesite. Se decide al arrancar y cada vez que cambian la lista o la ventana.
  const deferTools = settings?.mcpDeferTools ?? "auto";
  const applyMcpDeferral = () => {
    const mcpTools = registry.all().filter((t) => t.name.startsWith("mcp__"));
    const tokens = mcpTools.reduce((n, t) => n + estimateText(JSON.stringify(toolSpec(t))), 0);
    const defer = deferTools === "auto" ? tokens > main.contextWindow * 0.1 : deferTools && mcpTools.length > 0;
    registry.setDeferred(defer ? mcpTools.map((t) => t.name) : []);
    if (defer && !registry.get(TOOL_SEARCH)) registry.register(createToolSearchTool(registry));
    if (!defer && registry.get(TOOL_SEARCH)) registry.unregister((n) => n === TOOL_SEARCH);
  };
  if (!o.mcpTools) applyMcpDeferral();

  // Un `meta` en cada arranque. Un fork ya lleva el suyo, con forkedFrom.
  if (!(resumed && o.forkSession)) session.append(mainMeta(session.id));
  // Retomar una sesión que usó tools MCP que ya no están: el modelo las verá en la conversación pero no podrá llamarlas.
  if (resumed) warnings.push(...missingMcpTools(resumed.file, registry));

  /**
   * Carga una conversación guardada en el agente, con los tool_use cortados reparados. La reparación se escribe: si
   * solo estuviera en memoria, la siguiente retomada (o un fork) leería otra vez el tool_use sin su tool_result, ya en
   * mitad de la conversación, donde repairTranscript no mira. El modo, los «siempre», lo leído y el modelo y la ventana
   * no vienen de la sesión: vienen de esta invocación. El razonamiento guardado no se carga.
   */
  const load = (file: string, store: SessionStore) => {
    const read = JsonlSessionStore.readMessages(file);
    const missing = missingResults(read);
    if (missing.length) store.append({ type: "message", ts: new Date().toISOString(), message: { role: "user", content: missing } });
    main.restore(repairTranscript(read), store);
    // Las tareas de esa sesión, ya terminadas (murieron con su proceso): /tasks las enseña.
    tasks.restoreFinished(readTasks(file));
  };
  if (resumed) load(resumed.file, session);

  // Si cambia la lista de un servidor (list_changed, reconexión, caída), el modelo ve la nueva en la siguiente petición.
  mcp.onToolsChanged(() => {
    registry.unregister(isMcpToolName);
    registry.register(...createMcpTools(mcp, []));
    applyMcpDeferral();
    harness.session.append(mainMeta(harness.session.id));
  });

  // Inicio y fin de cada tarea en segundo plano, en el transcript de la sesión en curso.
  bus.on((e) => {
    if (e.t === "task_start")
      harness.session.append({ type: "task", ts: new Date().toISOString(), id: e.id, kind: e.kind, description: e.description, status: "running" });
    else if (e.t === "task_end")
      harness.session.append({
        type: "task",
        ts: new Date().toISOString(),
        id: e.id,
        kind: e.kind,
        description: tasks.get(e.id)?.description ?? "",
        status: e.status,
        summary: e.summary,
        ...(e.exitCode !== undefined ? { exitCode: e.exitCode } : {}),
      });
  });

  /** Cambia de transcript: el `meta` primero (salvo en un fork, que ya lo lleva) y después la conversación. */
  const switchTo = (target: { id?: string; file?: string }, meta = true) => {
    const next = new JsonlSessionStore(sessionsDir, target.id);
    if (meta) next.append(mainMeta(next.id));
    if (target.file) load(target.file, next);
    else main.restore([], next);
    subagentRuns.length = 0;
    harness.session = next;
  };

  const harness: Harness = {
    agent: main,
    provider,
    bus,
    registry,
    policy,
    bash,
    tasks,
    skills,
    mcp,
    agents,
    subagentRuns,
    session,
    resumed,
    sessionsDir,
    workspace,
    model,
    endpoint: o.provider ? o.provider.id : endpoint,
    startup: startupCounts(skills, agents, o.hooks ?? {}, settings?.projectHooks ?? countHooks(o.hooks), mcp),
    warnings,
    contextWindowConfigured: fixedWindow,
    setModel: (id, info) => {
      main.setModel(id);
      model = id;
      harness.model = id;
      if (!fixedWindow) {
        main.setContextWindow(info?.contextWindow ?? provider.capabilities.contextWindow);
        applyMcpDeferral();
      }
      harness.session.append(mainMeta(harness.session.id));
    },
    resume: (idOrPrefix) => {
      const target = resolveSession(sessionsDir, idOrPrefix);
      switchTo(target);
      warnings.push(...missingMcpTools(target.file, registry));
      return target;
    },
    fork: (dropPrompts) => {
      const current = harness.session;
      if (!(current instanceof JsonlSessionStore)) throw new Error("Esta sesión no se guarda en disco: no se puede hacer fork.");
      if (!main.messages.length) throw new Error("La sesión está vacía: no hay nada que copiar.");
      const target = forkSession(sessionsDir, current.file, { workspace, model, contextWindow: main.contextWindow, ...(dropPrompts ? { dropPrompts } : {}) });
      switchTo(target, false);
      return target;
    },
    clear: () => {
      const previous = main.messages.length ? harness.session.id : null;
      switchTo({});
      return previous;
    },
    endRun: async () => {
      const killed = await tasks.runEnd();
      for (const t of killed) bus.emit({ t: "warning", message: `Killed background ${t.kind}·${t.id} at the end of the run: ${t.description}` });
      return killed;
    },
    followUp: async (run, fo = {}) => {
      const max = fo.maxRounds ?? MAX_FOLLOW_UP_ROUNDS;
      const waitMs = fo.waitMs ?? FOLLOW_UP_WAIT_MS;
      const giveUp = async (why: string) => {
        for (const t of tasks.awaited()) {
          await tasks.kill(t.id, { notify: false, reason: `Killed ${why}.` });
          bus.emit({ t: "warning", message: `Killed background ${t.kind}·${t.id} ${why}: ${t.description}` });
        }
      };
      let last: RunResult | null = null;
      for (let round = 0; tasks.needsFollowUp(); round++) {
        if (round >= max) {
          await giveUp(`after ${max} follow-up rounds`);
          break;
        }
        if (!tasks.wakeups) {
          fo.onWait?.(tasks.awaited());
          const timeout = new AbortController();
          const timer = setTimeout(() => timeout.abort(), waitMs);
          await tasks.nextNotification(timeout.signal);
          clearTimeout(timer);
          if (!tasks.wakeups) {
            await giveUp(`after waiting ${Math.round(waitMs / 1000)}s for a notification`);
            break;
          }
        }
        const ns = tasks.drain();
        fo.onRound?.(ns);
        last = await run(notificationBlocks(ns));
        if (last.reason === "aborted" || last.reason === "error") break;
      }
      return last;
    },
    dispose: () => {
      tasks.disposeAll();
      bash.dispose();
      void mcp.dispose();
    },
  };
  return harness;
}

/** Las tools MCP que usó una sesión y que ya no están: el modelo las verá en la conversación pero no podrá llamarlas. */
function missingMcpTools(file: string, registry: ToolRegistry): string[] {
  const missing = new Set<string>();
  for (const r of JsonlSessionStore.readRecords(file))
    if (r.type === "message")
      for (const b of r.message.content) if (b.type === "tool_use" && b.name.startsWith("mcp__") && !registry.get(b.name)) missing.add(b.name);
  return missing.size ? [`This session used MCP tools that are not available now: ${[...missing].join(", ")}.`] : [];
}

const countHooks = (h: HookConfig | undefined) => Object.values(h ?? {}).reduce((n, list) => n + (list?.length ?? 0), 0);

/** Cuenta lo cargado por tipo. Los agentes integrados no cuentan: siempre están. */
function startupCounts(skills: Skill[], agents: AgentDefinition[], hooks: HookConfig, projectHooks: number, mcp: McpManager): StartupCounts {
  const custom = agents.filter((a) => a.source !== "integrado");
  const connected = mcp.servers().filter((s) => s.status === "connected");
  return {
    skills: { total: skills.length, project: skills.filter((s) => s.source === "proyecto").length },
    agents: { total: custom.length, project: custom.filter((a) => a.source === "proyecto").length },
    hooks: { total: countHooks(hooks), project: projectHooks },
    mcp: { total: connected.length, project: connected.filter((s) => s.source === "project").length },
  };
}

/** Protocolo: --provider > settings > $HARNESS_PROVIDER > openai (chat completions: Ollama). */
function resolveProviderType(flag: ProviderType | undefined, p: ProviderSettings | undefined, warnings: string[]): ProviderType {
  if (flag) return flag;
  if (p?.type) return p.type;
  const env = process.env.HARNESS_PROVIDER;
  if (env === "anthropic" || env === "openai") return env;
  if (env) warnings.push(`HARNESS_PROVIDER: unknown provider "${env}", using openai.`);
  return "openai";
}

function defaultEndpoint(type: ProviderType): string {
  if (type === "anthropic") return process.env.ANTHROPIC_BASE_URL ?? "https://api.anthropic.com";
  return process.env.OPENAI_BASE_URL ?? DEFAULT_BASE_URL;
}

/**
 * Clave: `$<provider.apiKeyEnv>`; si no, con chat completions `$OPENAI_API_KEY` (Ollama no la necesita), y con la
 * Messages API `$ANTHROPIC_API_KEY` (o `$ANTHROPIC_AUTH_TOKEN` con `auth: "bearer"`).
 */
function createProvider(p: ProviderSettings, baseURL: string, warnings: string[]): Provider {
  let apiKey: string | undefined;
  if (p.apiKeyEnv) {
    apiKey = process.env[p.apiKeyEnv];
    if (!apiKey) warnings.push(`provider.apiKeyEnv: $${p.apiKeyEnv} is not set.`);
  } else if (p.type === "openai") {
    apiKey = process.env.OPENAI_API_KEY;
  } else if (p.auth === "bearer") {
    apiKey = process.env.ANTHROPIC_AUTH_TOKEN ?? process.env.ANTHROPIC_API_KEY;
  }
  if (p.type === "openai") {
    return new OpenAIProvider({
      ...(apiKey ? { apiKey } : {}),
      baseURL,
      ...(p.headers ? { headers: p.headers } : {}),
      ...(p.contextWindow ? { contextWindow: p.contextWindow } : {}),
    });
  }
  return new AnthropicProvider({
    ...(apiKey ? { apiKey } : {}),
    ...(p.auth ? { auth: p.auth } : {}),
    baseURL,
    ...(p.headers ? { headers: p.headers } : {}),
    ...(p.cache !== undefined ? { cache: p.cache } : {}),
    ...(p.contextWindow ? { contextWindow: p.contextWindow } : {}),
  });
}

/** Lo que el subagente sabe de su papel, además de las instrucciones de su tipo. */
function subagentInstructions(def: AgentDefinition): string {
  return [
    "# Subagent",
    `You were launched by another agent as a "${def.name}" subagent. You do not see its conversation: the task you`,
    "received is all the context you have. You cannot ask questions; if something is ambiguous, make a reasonable",
    "choice and say so in your report. When you finish, your final message is returned to the caller as your report.",
    "",
    def.prompt,
  ].join("\n");
}

export { Agent, AnthropicProvider, BackgroundTasks, BashParser, EventBus, McpManager, OpenAIProvider, ToolRegistry };
export type * from "./providers/canonical.js";
export type * from "./core/events.js";
export type { Approver, ApprovalAnswer, ApprovalRequest } from "./core/loop.js";
export { denyAllApprover } from "./core/loop.js";
export { PolicyEngine } from "./policy/engine.js";
export type { Decision, PermissionMode, RuleSet } from "./policy/engine.js";
export type { SandboxChoice } from "./policy/sandbox/index.js";
export type { AgentConfig, RunResult } from "./core/loop.js";
export type { ContextPolicy } from "./context/manager.js";
export type { Tool, ToolCtx, ToolOutput, PermissionTarget } from "./tools/types.js";
export type { AgentDefinition } from "./agents/loader.js";
export type { SubagentRun } from "./agents/runs.js";
export type { TaskInfo, TaskNotification } from "./core/background.js";
export type { SessionRecord, SessionStore, SessionSummary } from "./session/jsonl-store.js";
export { JsonlSessionStore, MemorySessionStore, sessionsDirOf, sessionsRoot, workspaceKey } from "./session/jsonl-store.js";
export { defineTool } from "./tools/types.js";
