#!/usr/bin/env node
import readline from "node:readline/promises";
import path from "node:path";
import { CliError, HELP, type ParsedCli, parseCli } from "./cli-args.js";
import { notificationBlocks } from "./core/background.js";
import type { AgentEvent } from "./core/events.js";
import { type Approver, type RunResult, denyAllApprover } from "./core/loop.js";
import { loadEnvFile } from "./env.js";
import { type Harness, type HarnessOptions, createHarness } from "./index.js";
import { ttyApprover } from "./policy/approver.js";
import { type LoadedSettings, loadSettings } from "./policy/settings.js";
import { type Block, addUsage, emptyUsage } from "./providers/canonical.js";
import { type CommandOutput, type ReplContext, createCommands, fetchModels } from "./repl/commands.js";
import { resolveSession, sessionsDirOf } from "./session/jsonl-store.js";
import { replaySession } from "./session/replay.js";
import { TuiModel } from "./tui/model.js";
import { runTui } from "./tui/run.js";
import { banner } from "./ui/banner.js";
import { UsageMeter, compact, contextBar, formatFooter } from "./ui/footer.js";
import { startupHeader } from "./ui/header.js";
import { taskNotificationLine } from "./ui/lines.js";
import { mcpStatusOf } from "./ui/mcp.js";
import { formatModels, selectModels } from "./ui/models.js";
import { formatResumed } from "./ui/sessions.js";
import { SlashMenu } from "./ui/slash-menu.js";
import { createTextRenderer, tokens } from "./ui/text.js";
import { type Theme, themeFor } from "./ui/theme.js";
import { VERSION } from "./version.js";

/** stdout lleva la respuesta y las tablas; stderr, todo lo demás. Cada uno decide su color por separado. */
const out = themeFor(process.stdout);
const err = themeFor(process.stderr);

/** Las opciones del harness a partir de los flags y los settings. El flag manda sobre el fichero. */
function harnessOptions(cli: ParsedCli, workspace: string, settings: LoadedSettings, approver: Approver): HarnessOptions {
  const o = cli.options;
  return {
    workspace,
    settings,
    ...((o.permissionMode ?? settings.mode) ? { permissionMode: o.permissionMode ?? settings.mode } : {}),
    // El sandbox: --sandbox manda sobre el fichero; la red se corta con --no-network o desde el fichero.
    ...((o.sandbox ?? settings.sandbox.mode) ? { sandbox: o.sandbox ?? settings.sandbox.mode } : {}),
    network: o.noNetwork ? "none" : (settings.sandbox.network ?? "host"),
    // Las de settings y las de los flags van por separado: el registro `approval` dice de dónde vino la regla.
    rules: settings.rules,
    flagRules: { allow: o.allow, deny: o.deny },
    hooks: settings.hooks,
    mcp: o.noMcp ? false : { files: o.mcpConfig, strict: o.strictMcpConfig },
    ...(o.noAgents ? { agents: false } : {}),
    approver,
    ...(o.model ? { model: o.model } : {}),
    ...(o.baseURL ? { baseURL: o.baseURL } : {}),
    ...(o.provider ? { providerType: o.provider } : {}),
    ...(o.resume ? { resume: o.resume } : {}),
    ...(o.continue ? { continueLatest: true } : {}),
    ...(o.forkSession ? { forkSession: true } : {}),
    config: {
      ...(o.maxTurns ? { maxTurns: o.maxTurns } : {}),
      ...(o.contextWindow ? { contextWindow: o.contextWindow } : {}),
      ...(o.thinking ? { thinking: { type: "adaptive" as const } } : {}),
    },
  };
}

async function main(): Promise<number> {
  let cli: ParsedCli;
  try {
    cli = parseCli(process.argv.slice(2));
  } catch (e) {
    if (!(e instanceof CliError)) throw e;
    process.stderr.write(`${e.message}\n`);
    return 2;
  }
  const { command, options } = cli;
  if (command.kind === "help") {
    process.stdout.write(HELP);
    return 0;
  }
  if (command.kind === "version") {
    process.stdout.write(`harness ${VERSION}\n`);
    return 0;
  }

  const workspace = path.resolve(options.workspace ?? process.cwd());
  // Antes que nada: el .env puede traer la clave, el endpoint o el modelo.
  loadEnvFile(workspace, options.env);

  if (command.kind === "replay") return replay(command.id, workspace, options.until, options.contextWindow);

  const settings = loadSettings(workspace);

  // El prompt: el posicional, -p o, sin terminal en stdin, lo que llegue por ella.
  let prompt = command.kind === "run" ? command.prompt : null;
  if (command.kind === "run" && prompt === null && !process.stdin.isTTY) {
    prompt = (await readStdin()).trim() || null;
    if (prompt === null) {
      process.stderr.write(HELP);
      return 2;
    }
  }
  const interactive = command.kind === "run" && prompt === null;
  if (interactive && options.outputFormat === "stream-json") {
    process.stderr.write("--output-format stream-json necesita un prompt (posicional, -p o por stdin)\n");
    return 2;
  }
  // Con terminal en stdin y stderr se pregunta; sin ella (un script, `< /dev/null`), nadie contesta: `unattended`.
  const canAsk = !!process.stdin.isTTY && !!process.stderr.isTTY;
  // La TUI pinta todo en stdout: solo si es una terminal.
  const tui = interactive && canAsk && !!process.stdout.isTTY && !options.noTui;

  // El approver real depende de la interfaz, que se monta cuando ya existe el harness.
  let approve: Approver = denyAllApprover;
  const approver: Approver = (req) => approve(req);

  let h: Harness;
  try {
    h = await createHarness(harnessOptions(cli, workspace, settings, approver));
  } catch (e) {
    // Por ejemplo, `--sandbox bwrap` sin bwrap: pedir un sandbox concreto que no funciona impide arrancar.
    process.stderr.write(`fatal: ${e instanceof Error ? e.message : String(e)}\n`);
    return 1;
  }
  const commands = createCommands(h);
  const header = (t: Theme) =>
    startupHeader(h, { network: options.noNetwork ? "none" : (settings.sandbox.network ?? "host"), hooks: settings.hooks, projectSettings: !!settings.file }, t);

  if (command.kind === "models") {
    try {
      const view = { current: h.model, all: options.all, ...(command.filter ? { filter: command.filter } : {}) };
      const models = await fetchModels(h.provider);
      if (options.outputFormat === "stream-json") for (const m of selectModels(models, view)) process.stdout.write(`${JSON.stringify(m)}\n`);
      else process.stdout.write(formatModels(models, view, out));
      return 0;
    } catch (e) {
      process.stderr.write(`error: ${e instanceof Error ? e.message : String(e)}\n`);
      return 1;
    } finally {
      h.dispose();
    }
  }

  let current: AbortController | null = null;
  const interrupt = () => current?.abort();
  const runOnce = async (p: string | Block[]): Promise<RunResult> => {
    current = new AbortController();
    try {
      return await h.agent.run(p, current.signal);
    } finally {
      current = null;
    }
  };

  if (tui) return runTuiMode(h, commands, header, runOnce, interrupt, (a) => (approve = a));
  if (interactive) return runRepl(h, commands, header, canAsk, runOnce, (a) => (approve = a));
  return runHeadless(h, commands, header, prompt!, options.outputFormat, canAsk, runOnce, interrupt, (a) => (approve = a));
}

type Run = (p: string | Block[]) => Promise<RunResult>;

/** La TUI: un consumidor más del bus, que pone su propio approver. */
async function runTuiMode(
  h: Harness,
  commands: ReturnType<typeof createCommands>,
  header: (t: Theme) => string,
  runOnce: Run,
  interrupt: () => void,
  setApprover: (a: Approver) => void,
): Promise<number> {
  const meter = new UsageMeter(h.session.id);
  if (h.resumed) meter.seed(h.resumed);
  const footer = (e: AgentEvent): string | null => {
    const run = meter.onEvent(e);
    if (!run) return null;
    return formatFooter(run, { model: h.model, contextWindow: h.agent.contextWindow, cache: h.provider.capabilities.cache, width: process.stdout.columns, session: meter.session }, err);
  };
  const model = new TuiModel({ theme: err, footer });
  h.bus.on(model.onEvent);
  setApprover(model.requestApproval);
  const io: CommandOutput = { out: (s) => model.print(s), err: (s) => model.print(s), outTheme: err, errTheme: err, width: () => process.stdout.columns };
  const ctx: ReplContext = { h, meter, contextWindow: () => h.agent.contextWindow, io, select: model.requestSelect };
  model.print(intro(h, header, err, process.stdout.columns));
  for (const w of h.warnings) model.print(err.warn(`! ${w}`));
  if (h.resumed) model.print(formatResumed(h.resumed, h.agent.messages, err, process.stdout.columns));
  watchContextWindow(h);
  const status = () => {
    // Sin un turno medido (sesión nueva, /clear, turno fallido) el system prompt y las tools ya ocupan: se estima.
    const used = meter.session.contextTokens || h.agent.contextTokens();
    const contextWindow = h.agent.contextWindow;
    const p = contextWindow ? used / contextWindow : 0;
    const sep = err.muted(" · ");
    return `${err.muted("modelo")} ${err.accent(h.model)}${sep}${err.muted("modo")} ${err.accent(h.policy.mode)}${sep}${err.muted("ctx")} ${contextBar(p, 10, err)} ${err.muted(`${compact(used)}/${compact(contextWindow)} ${Math.round(p * 100)}%`)}${sep}${err.muted(`sesión ${h.session.id.slice(0, 8)}`)}`;
  };
  try {
    await runTui({ model, commands, ctx, theme: err, status, run: runOnce, interrupt, tasks: h.tasks });
    return 0;
  } finally {
    h.dispose();
  }
}

/** La REPL de línea (`--no-tui`, o sin terminal en stdout): los mismos comandos, con la salida de texto del lab. */
async function runRepl(
  h: Harness,
  commands: ReturnType<typeof createCommands>,
  header: (t: Theme) => string,
  canAsk: boolean,
  runOnce: Run,
  setApprover: (a: Approver) => void,
): Promise<number> {
  const menu = canAsk ? new SlashMenu(process.stdin, process.stderr, commands.list, err) : null;
  const rl = readline.createInterface({ input: menu?.input ?? process.stdin, output: process.stderr, terminal: canAsk });
  if (menu) menu.attach(rl);
  if (canAsk) setApprover(ttyApprover(rl));
  const text = createTextRenderer({ contextWindow: () => h.agent.contextWindow, canAsk });
  h.bus.on(text.onEvent);
  const io: CommandOutput = {
    out: (s) => process.stdout.write(s),
    err: (s) => process.stderr.write(s),
    outTheme: out,
    errTheme: err,
    width: () => process.stdout.columns,
  };
  const meter = new UsageMeter(h.session.id);
  if (h.resumed) meter.seed(h.resumed);
  h.bus.on((e) => void meter.onEvent(e));
  const ctx: ReplContext = { h, meter, contextWindow: () => h.agent.contextWindow, io };
  process.stderr.write(intro(h, header, err, process.stderr.columns));
  for (const w of h.warnings) process.stderr.write(`${err.warn(`! ${w}`)}\n`);
  if (h.resumed) process.stderr.write(`${formatResumed(h.resumed, h.agent.messages, err, process.stderr.columns)}\n`);
  watchContextWindow(h);
  const finish = (r: RunResult) => {
    if (!text.atLineStart) process.stdout.write("\n");
    if (r.error) process.stderr.write(`${err.error(`error: ${r.error}`)}\n`);
    else if (r.reason !== "end_turn") process.stderr.write(`${err.warn(`[${r.reason}]`)}\n`);
  };
  try {
    while (true) {
      commands.refreshSessions();
      if (menu) menu.enabled = true;
      // Un aviso de tarea con el prompt vacío corta la pregunta y lanza un turno; con texto a medias, irá con él.
      const asking = new AbortController();
      const off = h.tasks.onNotify(() => {
        if (!rl.line) asking.abort();
      });
      if (h.tasks.wakeups) asking.abort();
      let line: string | null;
      try {
        line = (await rl.question(`${err.accent("❯")} `, { signal: asking.signal })).trim();
      } catch (e) {
        // Ctrl+D o el final de stdin: se sale.
        if (!asking.signal.aborted) break;
        line = null;
      } finally {
        off();
        if (menu) menu.enabled = false;
      }
      if (line === null) {
        const ns = h.tasks.drain();
        if (!ns.length) continue;
        process.stderr.write(`\r\x1b[K${ns.map((n) => taskNotificationLine(n, err)).join("\n")}\n`);
        finish(await runOnce(notificationBlocks(ns)));
        continue;
      }
      if (!line) continue;
      const action = await commands.handle(line, ctx);
      if (action.kind === "exit") break;
      if (action.kind !== "run") continue;
      finish(await runOnce(action.prompt));
    }
    return 0;
  } finally {
    rl.close();
    menu?.dispose();
    h.dispose();
  }
}

/** Sin interfaz: una tarea y salir. Con 0 si acaba en `end_turn`, con 1 si no y con 130 con Ctrl+C. */
async function runHeadless(
  h: Harness,
  commands: ReturnType<typeof createCommands>,
  header: (t: Theme) => string,
  prompt: string,
  format: "text" | "stream-json",
  canAsk: boolean,
  runOnce: Run,
  interrupt: () => void,
  setApprover: (a: Approver) => void,
): Promise<number> {
  // Con terminal se pregunta por stderr; sin ella, nadie contesta y las preguntas se deniegan como `unattended`.
  const rl = canAsk ? readline.createInterface({ input: process.stdin, output: process.stderr, terminal: true }) : null;
  if (rl) setApprover(ttyApprover(rl));
  const text = format === "text" ? createTextRenderer({ contextWindow: () => h.agent.contextWindow, canAsk }) : null;
  // `stream-json`: cada evento del bus, tal cual, una línea JSON por evento en stdout.
  h.bus.on(text ? text.onEvent : (e) => void process.stdout.write(`${JSON.stringify(e)}\n`));
  process.stderr.write(header(plainIfJson(format)));
  for (const w of h.warnings) process.stderr.write(`! ${w}\n`);
  if (h.resumed) process.stderr.write(formatResumed(h.resumed, h.agent.messages, plainIfJson(format), process.stderr.columns || 100));
  process.stderr.write("\n");
  if (format === "stream-json" && h.mcp.servers().length)
    process.stdout.write(`${JSON.stringify({ t: "mcp_status", servers: h.mcp.servers().map(mcpStatusOf) })}\n`);

  let interrupted = false;
  process.on("SIGINT", () => {
    interrupted = true;
    interrupt();
  });
  // Con terminal, readline captura Ctrl+C: si había una pregunta pendiente, se sale sin ejecutar nada más.
  rl?.once("SIGINT", () => {
    process.stderr.write("\ninterrumpido\n");
    h.dispose();
    process.exit(130);
  });

  const line = (s: string) => (text ? text.line(s) : undefined);
  const io: CommandOutput = { out: (s) => process.stdout.write(s), err: (s) => process.stderr.write(s), outTheme: out, errTheme: err, width: () => process.stdout.columns };
  const ctx: ReplContext = { h, meter: new UsageMeter(h.session.id), contextWindow: () => h.agent.contextWindow, io };
  let first: string;
  try {
    // `/<skill> args` o `/<servidor>:<prompt>`, como en la interfaz.
    first = (await commands.expandMcpPrompt(prompt, ctx)) ?? commands.expandSkill(prompt, ctx) ?? prompt;
  } catch (e) {
    process.stderr.write(`error: ${e instanceof Error ? e.message : String(e)}\n`);
    h.dispose();
    return 1;
  }
  let result = await runOnce(first);
  // El principal: lo de todos sus runs (el de la pregunta y los que lanzan los avisos de subagentes en segundo plano).
  let totals = { turns: result.turns, toolCalls: result.toolCalls, usage: result.usage, peakContext: result.peakContext };
  // Subagentes en segundo plano: se espera a sus informes y se hace otro run con ellos (con un límite de rondas).
  if (result.reason === "end_turn") {
    const last = await h.followUp(
      async (p) => {
        const r = await runOnce(p);
        totals = { turns: totals.turns + r.turns, toolCalls: totals.toolCalls + r.toolCalls, usage: addUsage(totals.usage, r.usage), peakContext: Math.max(totals.peakContext, r.peakContext) };
        return r;
      },
      {
        onWait: (ps) => line(`… esperando a ${ps.map((p) => `${p.kind}·${p.id}`).join(", ")}`),
        onRound: (ns) => line(`<- ${ns.map((n) => `${n.task.kind}·${n.task.id}`).join(", ")}: otro run con su aviso`),
      },
    );
    if (last) result = last;
  }
  // Una ejecución sin interfaz no tiene turno siguiente: los comandos que sigan en segundo plano se matan (y se avisa).
  await h.endRun();
  if (text && !text.atLineStart) process.stdout.write("\n");
  process.stderr.write(`\n[${result.reason}] ${totals.turns} turnos, ${totals.toolCalls} llamadas, ${tokens(totals.usage)}, contexto máximo ${totals.peakContext}\n`);
  // Lo que gastaron los subagentes va aparte: no ocupó la ventana del principal, pero se pagó igual.
  if (h.subagentRuns.length) {
    const u = h.subagentRuns.reduce((acc, r) => addUsage(acc, r.usage), emptyUsage());
    process.stderr.write(
      `[subagentes] ${h.subagentRuns.length} (${h.subagentRuns.map((r) => `${r.type}·${r.id}`).join(", ")}), ${tokens(u)}, ` +
        `contexto máximo ${Math.max(...h.subagentRuns.map((r) => r.peakContext))}\n`,
    );
  }
  if (result.error) process.stderr.write(`${result.error}\n`);
  rl?.close();
  h.dispose();
  if (interrupted) return 130;
  return result.reason === "end_turn" ? 0 : 1;
}

/** Con `stream-json` la salida la lee un programa: la cabecera de stderr va sin color. */
const plainIfJson = (format: string): Theme => (format === "stream-json" ? themeFor({ isTTY: false }) : themeFor(process.stderr));

/** Banner, cabecera de arranque y cómo se maneja. */
function intro(h: Harness, header: (t: Theme) => string, t: Theme, columns: number | undefined): string {
  return (
    banner({ columns, color: t.enabled, subtitle: `agente de código en terminal · v${VERSION}` }) +
    header(t) +
    `${t.muted("endpoint:")} ${t.path(h.endpoint)}\n` +
    t.muted("Ctrl+C interrumpe la tarea en curso; dos veces, sale. Escribe / para ver los comandos.") +
    "\n\n"
  );
}

/** Sin ventana fijada, la del catálogo del endpoint es mejor que la del adaptador. En segundo plano. */
function watchContextWindow(h: Harness): void {
  if (h.contextWindowConfigured || !h.provider.listModels) return;
  h.provider
    .listModels(AbortSignal.timeout(10_000))
    .then((ms) => {
      const w = ms.find((m) => m.id === h.model)?.contextWindow;
      if (w) h.agent.setContextWindow(w);
    })
    .catch(() => undefined);
}

async function replay(id: string | undefined, workspace: string, until: number | undefined, contextWindow: number | undefined): Promise<number> {
  if (!id) {
    process.stderr.write("Uso: harness replay <id> [--until n] [--context-window n]\n");
    return 2;
  }
  const target = resolveSession(sessionsDirOf(workspace), id);
  const report = await replaySession({
    workspace,
    file: target.file,
    ...(until ? { until } : {}),
    ...(contextWindow ? { config: { contextWindow } } : {}),
    onRun: (i, prompt) => {
      const t = prompt.find((b) => b.type === "text");
      const line = t?.type === "text" ? t.text.replace(/\s+/g, " ").trim() : "";
      process.stderr.write(`${err.muted(`${String(i).padStart(3)} ›`)} ${line.slice(0, (process.stderr.columns ?? 100) - 8)}\n`);
    },
  });
  const sep = err.muted(" · ");
  const stats = [`${report.runs} prompts`, `${report.turns} turnos`, `${report.toolCalls} tools`, `${report.compactions} compactaciones`];
  if (report.cut) stats.push(`${report.cut} cortados en el original`);
  process.stderr.write(`${err.muted(`replay ${target.id.slice(0, 8)}:`)} ${stats.join(sep)}\n`);
  const d = report.divergence;
  if (!d) {
    process.stderr.write(`${err.ok("✓")} sin divergencias\n`);
    return 0;
  }
  process.stderr.write(`${err.error("✗")} divergencia en el mensaje ${d.index}\n  ${err.muted("esperado:")} ${d.expected}\n  ${err.muted("obtenido:")} ${d.actual}\n`);
  return 1;
}

async function readStdin(): Promise<string> {
  const chunks: Buffer[] = [];
  for await (const c of process.stdin) chunks.push(c as Buffer);
  return Buffer.concat(chunks).toString("utf8");
}

main().then(
  (code) => process.exit(code),
  (e: unknown) => {
    process.stderr.write(`fatal: ${e instanceof Error ? e.message : String(e)}\n`);
    process.exit(1);
  },
);
