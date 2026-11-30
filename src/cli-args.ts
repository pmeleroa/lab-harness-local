import { parseArgs } from "node:util";
import type { PermissionMode } from "./policy/engine.js";
import type { SandboxChoice } from "./policy/sandbox/index.js";
import { PERMISSION_MODES, type ProviderType, SANDBOX_CHOICES } from "./policy/settings.js";

export const HELP = `harness: un agente de código en terminal

Uso:
  harness                           interfaz de terminal (TUI); --no-tui, la REPL de línea
  harness "<pregunta>"              una tarea y salir (sin interfaz); también -p "<pregunta>"
  echo "<pregunta>" | harness       el prompt por stdin, sin terminal
  harness models [filtro]           lista los modelos del endpoint y sale
  harness replay <id> [--until n]   reproduce una sesión con lo grabado (sin modelo ni tools) y compara
  harness -c | -r <id>              continúa la última sesión del workspace, o una concreta

Opciones:
  -w, --workspace <dir>             directorio sobre el que trabaja (defecto: el actual)
  -p, --print <pregunta>            una tarea y salir
      --output-format <fmt>         text (defecto) | stream-json: una línea JSON por evento
  -m, --model <id>                  modelo (defecto: settings, $HARNESS_MODEL o qwen2.5:7b)
      --base-url <url>              endpoint del modelo; con chat completions, con /v1
                                    (defecto: settings, $OPENAI_BASE_URL o http://localhost:11434/v1)
      --provider <tipo>             openai (chat completions, defecto) | anthropic (Messages API)
      --context-window <n>          ventana de contexto del modelo, en tokens (defecto: 4096)
      --max-turns <n>               turnos máximos de cada tarea (defecto: 25)
      --permission-mode <modo>      default (pregunta antes de escribir) | acceptEdits (escribe dentro del
                                    workspace) | plan (solo lee) | bypass (no pregunta; un deny sigue ganando)
      --allow <regla>               regla allow extra, repetible: --allow "Edit(src/**)"
      --deny <regla>                regla deny extra, repetible: --deny "Edit(**/.env*)"
      --sandbox <modo>              auto (defecto: bwrap en Linux, sandbox-exec en macOS) | bwrap | seatbelt |
                                    none (los comandos corren con todos tus permisos)
      --no-network                  sin red dentro del sandbox
      --no-agents                   sin subagentes (quita la tool Agent)
      --mcp-config <fichero>        servidores MCP de este fichero (relativo al workspace), repetible
      --strict-mcp-config           solo los servidores de --mcp-config
      --no-mcp                      sin servidores MCP
  -c, --continue                    continúa la sesión más reciente de este workspace
  -r, --resume <id>                 continúa la sesión indicada (id o prefijo)
      --fork-session                con -c / -r: continúa en una copia; la sesión original no cambia
      --no-tui                      la REPL de línea en lugar de la TUI
      --thinking                    pide razonamiento extendido a los proveedores que lo necesitan
      --env <fichero>               variables de entorno (defecto: <workspace>/.env si existe; el entorno gana)
      --all                         con "models": incluye los retirados
      --until <n>                   con "replay": solo los primeros n prompts
  -v, --version
  -h, --help

Las sesiones se guardan en ~/.harness/sessions/<workspace>-<hash>/<id>.jsonl, y los settings de usuario en
~/.harness/settings.json. El agente no puede escribir en ~/.harness, y los comandos no lo ven.
`;

/** Un argumento inválido: la CLI sale con 2. */
export class CliError extends Error {}

export type CliCommand =
  | { kind: "help" }
  | { kind: "version" }
  | { kind: "models"; filter?: string }
  | { kind: "replay"; id?: string }
  /** `prompt`: el posicional o `-p`; null si no hay (se lee de stdin o se abre la interfaz). */
  | { kind: "run"; prompt: string | null };

export interface CliOptions {
  workspace?: string;
  model?: string;
  baseURL?: string;
  provider?: ProviderType;
  contextWindow?: number;
  maxTurns?: number;
  permissionMode?: PermissionMode;
  allow: string[];
  deny: string[];
  sandbox?: SandboxChoice;
  noNetwork: boolean;
  noAgents: boolean;
  mcpConfig: string[];
  strictMcpConfig: boolean;
  noMcp: boolean;
  continue: boolean;
  resume?: string;
  forkSession: boolean;
  outputFormat: "text" | "stream-json";
  noTui: boolean;
  thinking: boolean;
  env?: string;
  all: boolean;
  until?: number;
}

export interface ParsedCli {
  command: CliCommand;
  options: CliOptions;
}

/** Los posicionales que son subcomandos: ganan a un prompt que se llame igual. */
export const SUBCOMMANDS = new Set(["models", "replay"]);

const positiveInt = (flag: string, v: string | undefined): number | undefined => {
  if (v === undefined) return undefined;
  const n = Number(v);
  if (!Number.isInteger(n) || n < 1) throw new CliError(`${flag} debe ser un entero positivo`);
  return n;
};

/**
 * Lee los argumentos. El prompt va como posicional (la forma de las partes 2 a 8) o con `-p`; si el primer posicional
 * es `models` o `replay`, es un subcomando. Lanza CliError con un argumento inválido.
 */
export function parseCli(argv: string[]): ParsedCli {
  let parsed;
  try {
    parsed = parseArgs({
      args: argv,
      allowPositionals: true,
      options: {
        workspace: { type: "string", short: "w" },
        print: { type: "string", short: "p" },
        "output-format": { type: "string" },
        model: { type: "string", short: "m" },
        "base-url": { type: "string" },
        provider: { type: "string" },
        "context-window": { type: "string" },
        "max-turns": { type: "string" },
        "permission-mode": { type: "string" },
        allow: { type: "string", multiple: true, default: [] },
        deny: { type: "string", multiple: true, default: [] },
        sandbox: { type: "string" },
        "no-network": { type: "boolean", default: false },
        "no-agents": { type: "boolean", default: false },
        "mcp-config": { type: "string", multiple: true, default: [] },
        "strict-mcp-config": { type: "boolean", default: false },
        "no-mcp": { type: "boolean", default: false },
        continue: { type: "boolean", short: "c", default: false },
        resume: { type: "string", short: "r" },
        "fork-session": { type: "boolean", default: false },
        "no-tui": { type: "boolean", default: false },
        thinking: { type: "boolean", default: false },
        env: { type: "string" },
        all: { type: "boolean", default: false },
        until: { type: "string" },
        help: { type: "boolean", short: "h", default: false },
        version: { type: "boolean", short: "v", default: false },
      },
    });
  } catch (e) {
    throw new CliError(e instanceof Error ? e.message : String(e));
  }
  const { values: v, positionals } = parsed;

  const format = v["output-format"] ?? "text";
  if (format !== "text" && format !== "stream-json") throw new CliError("--output-format debe ser text o stream-json");
  const mode = v["permission-mode"];
  if (mode && !PERMISSION_MODES.has(mode)) throw new CliError("--permission-mode debe ser default, acceptEdits, plan o bypass");
  const sandbox = v.sandbox;
  if (sandbox && !SANDBOX_CHOICES.has(sandbox)) throw new CliError("--sandbox debe ser auto, bwrap, seatbelt o none");
  const provider = v.provider;
  if (provider && provider !== "openai" && provider !== "anthropic") throw new CliError("--provider debe ser openai o anthropic");
  if (v.continue && v.resume) throw new CliError("--continue y --resume son excluyentes");
  if (v["strict-mcp-config"] && !v["mcp-config"].length) throw new CliError("--strict-mcp-config necesita --mcp-config");

  const options: CliOptions = {
    ...(v.workspace ? { workspace: v.workspace } : {}),
    ...(v.model ? { model: v.model } : {}),
    ...(v["base-url"] ? { baseURL: v["base-url"] } : {}),
    ...(provider ? { provider: provider as ProviderType } : {}),
    ...(v["context-window"] !== undefined ? { contextWindow: positiveInt("--context-window", v["context-window"])! } : {}),
    ...(v["max-turns"] !== undefined ? { maxTurns: positiveInt("--max-turns", v["max-turns"])! } : {}),
    ...(mode ? { permissionMode: mode as PermissionMode } : {}),
    allow: v.allow,
    deny: v.deny,
    ...(sandbox ? { sandbox: sandbox as SandboxChoice } : {}),
    noNetwork: v["no-network"],
    noAgents: v["no-agents"],
    mcpConfig: v["mcp-config"],
    strictMcpConfig: v["strict-mcp-config"],
    noMcp: v["no-mcp"],
    continue: v.continue,
    ...(v.resume ? { resume: v.resume } : {}),
    forkSession: v["fork-session"],
    outputFormat: format,
    noTui: v["no-tui"],
    thinking: v.thinking,
    ...(v.env ? { env: v.env } : {}),
    all: v.all,
    ...(v.until !== undefined ? { until: positiveInt("--until", v.until)! } : {}),
  };

  if (v.help) return { command: { kind: "help" }, options };
  if (v.version) return { command: { kind: "version" }, options };

  const [first, ...rest] = positionals;
  if (first !== undefined && SUBCOMMANDS.has(first)) {
    if (v.print !== undefined) throw new CliError(`-p no va con el subcomando ${first}`);
    if (first === "models") return { command: { kind: "models", ...(rest[0] ? { filter: rest[0] } : {}) }, options };
    return { command: { kind: "replay", ...(rest[0] ? { id: rest[0] } : {}) }, options };
  }
  const positional = positionals.join(" ").trim();
  if (positional && v.print !== undefined) throw new CliError("el prompt va como posicional o con -p, no con los dos");
  const prompt = (v.print ?? positional).trim();
  if (v.print !== undefined && !prompt) throw new CliError("-p necesita un prompt");
  return { command: { kind: "run", prompt: prompt || null }, options };
}
