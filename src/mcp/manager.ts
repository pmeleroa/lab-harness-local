import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport, getDefaultEnvironment } from "@modelcontextprotocol/sdk/client/stdio.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import type { Transport } from "@modelcontextprotocol/sdk/shared/transport.js";
import type { CallToolResult, GetPromptResult, Prompt, ReadResourceResult, Resource, Tool } from "@modelcontextprotocol/sdk/types.js";
import { UnauthorizedError } from "@modelcontextprotocol/sdk/client/auth.js";
import os from "node:os";
import { type Sandbox, noSandbox } from "../policy/sandbox/index.js";
import { VERSION } from "../version.js";
import type { McpServerConfig, McpServerEntry, McpSource } from "./config.js";
import { DEFAULT_CALLBACK_PORT, FileOAuthProvider, waitForCallback } from "./oauth.js";

export type McpStatus = "pending" | "connected" | "failed";

export interface McpTool {
  server: string;
  name: string;
  description?: string;
  inputSchema: Tool["inputSchema"];
  /** Lo que declara el servidor (readOnlyHint...). Informativo: la policy no se fía de ello. */
  annotations?: Tool["annotations"];
}

export interface McpServerState {
  name: string;
  source: McpSource;
  config: McpServerConfig;
  status: McpStatus;
  /** Por qué falló (incluye las últimas líneas de stderr de un servidor stdio). */
  error?: string;
  tools: McpTool[];
  /** Nombre y versión que declara el servidor. */
  serverInfo?: { name: string; version: string };
  /** El servidor pide OAuth y no hay credenciales válidas: `/mcp login <servidor>`. */
  needsAuth?: boolean;
  /** Si el servidor ofrece resources (`resources` en sus capabilities). */
  resources?: boolean;
  /** Sus prompts (se listan al conectar si los ofrece). */
  prompts: McpPrompt[];
  /** Con qué sandbox se lanzó el proceso stdio (`none` solo con `--sandbox none` o si no hay ninguno disponible). */
  sandbox: Sandbox["name"];
}

export interface McpPrompt {
  server: string;
  name: string;
  description?: string;
  arguments: { name: string; description?: string; required?: boolean }[];
}

export type McpResource = Resource & { server: string };

export interface McpManagerOptions {
  /** cwd de los servidores stdio. */
  workspace: string;
  /** Límite para conectar y listar tools. Defecto 10 s. */
  connectTimeoutMs?: number;
  /** Límite de una llamada sin progreso. Defecto 10 min: una tool MCP puede ser un build o una consulta larga. */
  callTimeoutMs?: number;
  clientInfo?: { name: string; version: string };
  /** El mismo sandbox que Bash y los hooks: todo servidor stdio corre dentro. */
  sandbox?: Sandbox;
  hiddenPaths?: string[];
  /** La red del harness. Si está cortada, ningún servidor la tiene. */
  network?: "none" | "host";
}

interface Live {
  client: Client;
  /** Relectura de tools en curso tras un list_changed. */
  refreshing?: Promise<void>;
  transport: Transport;
  stderr: StderrTail;
}

/** Conexiones con los servidores MCP de la sesión. Un fallo deja el servidor en `failed`, nunca lanza al arrancar. */
export class McpManager {
  private readonly states = new Map<string, McpServerState>();
  private readonly live = new Map<string, Live>();
  private readonly listeners = new Set<(server: string) => void>();
  /** Último intento de reconexión automática por servidor HTTP. */
  private readonly lastRetry = new Map<string, number>();
  private disposed = false;

  constructor(
    entries: McpServerEntry[],
    private readonly o: McpManagerOptions,
  ) {
    const sandbox = o.sandbox ?? noSandbox;
    for (const e of entries)
      this.states.set(e.name, { name: e.name, source: e.source, config: e.config, status: "pending", tools: [], prompts: [], sandbox: e.config.type === "stdio" ? sandbox.name : "none" });
  }

  /** Conecta todos en paralelo. Resuelve cuando cada uno está conectado o ha fallado. */
  async connectAll(): Promise<void> {
    await Promise.all([...this.states.keys()].map((n) => this.connect(n)));
  }

  servers(): McpServerState[] {
    return [...this.states.values()];
  }

  /**
   * Avisa cuando cambian las tools disponibles de un servidor: su lista cambió (`list_changed`), se reconectó o se
   * cayó. Devuelve la función para dejar de escuchar.
   */
  onToolsChanged(fn: (server: string) => void): () => void {
    this.listeners.add(fn);
    return () => this.listeners.delete(fn);
  }

  /** Cierra la conexión (si la hay) y vuelve a conectar. Resuelve con el estado final. */
  async reconnect(name: string): Promise<McpServerState> {
    const state = this.states.get(name);
    if (!state) throw new Error(`No MCP server "${name}"`);
    const old = this.live.get(name);
    this.live.delete(name);
    await old?.client.close().catch(() => {});
    Object.assign(state, { status: "pending", tools: [], prompts: [] });
    delete state.error;
    delete state.needsAuth;
    await this.connect(name);
    this.changed(name);
    return state;
  }

  /** Tools de los servidores conectados. */
  tools(): McpTool[] {
    return this.servers().flatMap((s) => (s.status === "connected" ? s.tools : []));
  }

  /**
   * Las que se ofrecen al modelo: las de los conectados y las últimas conocidas de los que se cayeron. Así una
   * llamada a un servidor caído da un error con el motivo (y uno HTTP se reconecta) en lugar de "Unknown tool".
   */
  offeredTools(): McpTool[] {
    return this.servers().flatMap((s) => s.tools);
  }

  async callTool(server: string, tool: string, args: Record<string, unknown>, signal?: AbortSignal): Promise<CallToolResult> {
    let live = this.live.get(server);
    const state = this.states.get(server);
    // Un servidor HTTP caído (red, reinicio) se reintenta una vez, como mucho cada 30 s. Uno stdio no: si el
    // proceso murió, lo más probable es que vuelva a morir; para eso está /mcp reconnect.
    if (!live && state?.config.type === "http" && Date.now() - (this.lastRetry.get(server) ?? 0) > 30_000) {
      this.lastRetry.set(server, Date.now());
      await this.reconnect(server);
      live = this.live.get(server);
    }
    if (!live || state?.status !== "connected")
      throw new Error(`MCP server "${server}" is not connected${state?.error ? `: ${state.error}` : ""}`);
    const result = await live.client.callTool({ name: tool, arguments: args }, undefined, {
      ...(signal ? { signal } : {}),
      timeout: this.o.callTimeoutMs ?? 600_000,
      resetTimeoutOnProgress: true,
    });
    // Un list_changed que mandó la propia llamada llega antes que su respuesta: se espera a releer, para que el
    // modelo vea la lista nueva en la siguiente petición.
    await new Promise((r) => setImmediate(r));
    await live.refreshing;
    // Servidores antiguos pueden devolver `toolResult` en lugar de `content`.
    if (!Array.isArray(result.content)) return { content: [{ type: "text", text: JSON.stringify(result.toolResult ?? result) }] };
    return result as CallToolResult;
  }

  /** Resources de un servidor (o de todos los conectados que los ofrecen). */
  async listResources(server?: string, signal?: AbortSignal): Promise<McpResource[]> {
    const names = server ? [server] : this.servers().filter((s) => s.status === "connected" && s.resources).map((s) => s.name);
    const out: McpResource[] = [];
    for (const name of names) {
      const live = this.connected(name);
      let cursor: string | undefined;
      do {
        const page = await live.client.listResources(cursor ? { cursor } : {}, { ...(signal ? { signal } : {}) });
        out.push(...page.resources.map((r) => ({ ...r, server: name })));
        cursor = page.nextCursor;
      } while (cursor);
    }
    return out;
  }

  async readResource(server: string, uri: string, signal?: AbortSignal): Promise<ReadResourceResult> {
    return this.connected(server).client.readResource({ uri }, { ...(signal ? { signal } : {}) });
  }

  async getPrompt(server: string, name: string, args: Record<string, string>): Promise<GetPromptResult> {
    return this.connected(server).client.getPrompt({ name, arguments: args });
  }

  /**
   * Autoriza un servidor HTTP con OAuth: abre la URL de autorización con `open` (el navegador), espera el
   * callback en 127.0.0.1, guarda los tokens y reconecta. Resuelve con el estado final.
   */
  async login(name: string, open: (url: URL) => void | Promise<void>, timeoutMs?: number): Promise<McpServerState> {
    const state = this.states.get(name);
    if (!state) throw new Error(`No MCP server "${name}"`);
    const c = state.config;
    if (c.type !== "http" || !c.oauth) throw new Error(`MCP server "${name}" does not use OAuth`);
    let provider!: FileOAuthProvider;
    const cb = waitForCallback(c.oauth.callbackPort ?? DEFAULT_CALLBACK_PORT, (s) => provider.checkState(s), timeoutMs);
    provider = new FileOAuthProvider(name, c.url, c.oauth, open);
    const transport = new StreamableHTTPClientTransport(new URL(c.url), { requestInit: { headers: c.headers }, authProvider: provider });
    const client = new Client(this.o.clientInfo ?? { name: "harness", version: VERSION });
    try {
      await cb.ready;
      try {
        await client.connect(transport, { timeout: this.o.connectTimeoutMs ?? 10_000 });
      } catch (e) {
        if (!(e instanceof UnauthorizedError)) throw e;
        await transport.finishAuth(await cb.code);
      }
    } finally {
      cb.close();
      await client.close().catch(() => {});
    }
    return this.reconnect(name);
  }

  private connected(server: string): Live {
    const live = this.live.get(server);
    const state = this.states.get(server);
    if (!state) throw new Error(`No MCP server "${server}"`);
    if (!live || state.status !== "connected") throw new Error(`MCP server "${server}" is not connected${state.error ? `: ${state.error}` : ""}`);
    return live;
  }

  /** Cierra las conexiones y termina los procesos stdio. */
  async dispose(): Promise<void> {
    this.disposed = true;
    const all = [...this.live.values()];
    this.live.clear();
    await Promise.allSettled(all.map((l) => l.client.close()));
  }

  private async connect(name: string): Promise<void> {
    const state = this.states.get(name)!;
    const timeout = this.o.connectTimeoutMs ?? 10_000;
    const stderr = new StderrTail();
    let transport: Transport;
    try {
      transport = this.transport(name, state.config, stderr);
    } catch (e) {
      Object.assign(state, { status: "failed", error: e instanceof Error ? e.message : String(e) });
      return;
    }
    const client = new Client(this.o.clientInfo ?? { name: "harness", version: VERSION }, {
      listChanged: {
        // Sin autoRefresh: se relee con paginación, igual que al conectar.
        tools: {
          autoRefresh: false,
          debounceMs: 0,
          onChanged: () => {
            const live = this.live.get(name);
            if (live?.client !== client) return;
            live.refreshing = listTools(client, name, timeout).then(
              (tools) => {
                if (this.live.get(name)?.client !== client) return;
                state.tools = tools;
                this.changed(name);
              },
              () => {}, // si falla, se quedan las de antes
            );
          },
        },
      },
    });
    try {
      await client.connect(transport, { timeout });
      const tools = await listTools(client, name, timeout);
      if (this.disposed) {
        await client.close();
        return;
      }
      const info = client.getServerVersion();
      const caps = client.getServerCapabilities();
      // Un servidor que no lista bien sus prompts no deja de servir sus tools.
      const prompts = caps?.prompts ? await listPrompts(client, name, timeout).catch(() => []) : [];
      Object.assign(state, {
        status: "connected",
        tools,
        prompts,
        resources: !!caps?.resources,
        ...(info ? { serverInfo: { name: info.name, version: info.version } } : {}),
      });
      this.live.set(name, { client, transport, stderr });
      // Si el servidor muere después, se marca como caído: las llamadas siguientes dan un error claro.
      client.onclose = () => {
        if (this.live.get(name)?.client !== client) return;
        this.live.delete(name);
        if (this.disposed) return;
        Object.assign(state, { status: "failed", error: withStderr("connection closed", stderr) });
        this.changed(name);
      };
    } catch (e) {
      await client.close().catch(() => {});
      if (e instanceof UnauthorizedError) Object.assign(state, { status: "failed", needsAuth: true, error: `needs authorization: /mcp login ${name}` });
      else Object.assign(state, { status: "failed", error: withStderr(errorText(e, timeout), stderr) });
    }
  }

  private changed(server: string): void {
    for (const fn of this.listeners) fn(server);
  }

  private transport(name: string, c: McpServerConfig, stderr: StderrTail): Transport {
    if (c.type === "http")
      return new StreamableHTTPClientTransport(new URL(c.url), {
        requestInit: { headers: c.headers },
        // Al conectar no se abre el navegador: sin tokens válidos, el servidor queda pendiente de /mcp login.
        ...(c.oauth ? { authProvider: new FileOAuthProvider(name, c.url, c.oauth, () => {}) } : {}),
      });
    // Dentro del sandbox, como Bash: escritura solo en el workspace y el tmp, sin leer las rutas de credenciales.
    // La red, la del harness; el servidor solo puede cortarla para sí.
    const sandbox = this.o.sandbox ?? noSandbox;
    const network = this.o.network === "none" || c.network === "none" ? "none" : "host";
    const argv = sandbox.wrap([c.command, ...c.args], {
      cwd: this.o.workspace,
      writablePaths: [this.o.workspace, os.tmpdir()],
      hiddenPaths: this.o.hiddenPaths ?? [],
      network,
    });
    // `env` sustituye al entorno entero en el SDK: se parte del mínimo seguro que da el SDK (PATH, HOME...), no de
    // todo el nuestro. Las credenciales llegan solo por el `env` de su configuración.
    const t = new StdioClientTransport({
      command: argv[0]!,
      args: argv.slice(1),
      env: { ...getDefaultEnvironment(), ...c.env },
      cwd: this.o.workspace,
      stderr: "pipe",
    });
    t.stderr?.on("data", (d: Buffer) => stderr.push(d.toString("utf8")));
    return t;
  }
}

async function listTools(client: Client, server: string, timeout: number): Promise<McpTool[]> {
  const tools: McpTool[] = [];
  let cursor: string | undefined;
  do {
    const page = await client.listTools(cursor ? { cursor } : {}, { timeout });
    for (const t of page.tools)
      tools.push({ server, name: t.name, inputSchema: t.inputSchema, ...(t.description ? { description: t.description } : {}), ...(t.annotations ? { annotations: t.annotations } : {}) });
    cursor = page.nextCursor;
  } while (cursor);
  return tools;
}

async function listPrompts(client: Client, server: string, timeout: number): Promise<McpPrompt[]> {
  const out: McpPrompt[] = [];
  let cursor: string | undefined;
  do {
    const page = await client.listPrompts(cursor ? { cursor } : {}, { timeout });
    out.push(...page.prompts.map((p: Prompt) => ({ server, name: p.name, arguments: p.arguments ?? [], ...(p.description ? { description: p.description } : {}) })));
    cursor = page.nextCursor;
  } while (cursor);
  return out;
}

function errorText(e: unknown, timeout: number): string {
  const msg = e instanceof Error ? e.message : String(e);
  if (/timed out|RequestTimeout|-32001/i.test(msg)) return `no response after ${Math.round(timeout / 1000)}s`;
  return msg.replace(/^MCP error -?\d+: /, "");
}

function withStderr(msg: string, stderr: StderrTail): string {
  const tail = stderr.text();
  return tail ? `${msg} (stderr: ${tail})` : msg;
}

/** Últimos caracteres de stderr: un servidor stdio que falla suele explicar por qué ahí. */
class StderrTail {
  private buf = "";
  push(s: string): void {
    this.buf = (this.buf + s).slice(-2000);
  }
  text(): string {
    return this.buf.trim().split("\n").slice(-3).join(" | ").slice(-300);
  }
}
