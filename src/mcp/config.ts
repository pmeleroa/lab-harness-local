import { readFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { z } from "zod";
import type { OAuthOptions } from "./oauth.js";

const StdioSchema = z.object({
  type: z.literal("stdio").optional(),
  command: z.string().min(1),
  args: z.array(z.string()).default([]),
  env: z.record(z.string(), z.string()).default({}),
  /**
   * En el lab, todo servidor stdio corre dentro del sandbox, como Bash y los hooks. Aquí solo se puede cortar
   * su red (`{ "network": "none" }`); `false` se ignora con aviso: una configuración no puede apagar el sandbox.
   */
  sandbox: z.union([z.boolean(), z.object({ network: z.enum(["none", "host"]).optional() })]).optional(),
});

const HttpSchema = z.object({
  type: z.enum(["http", "streamable-http"]).optional(),
  url: z.string().min(1),
  headers: z.record(z.string(), z.string()).default({}),
  /**
   * OAuth (por defecto, si no hay cabecera Authorization): las credenciales se piden con `/mcp login <servidor>` y
   * se guardan en ~/.harness/mcp-auth. false lo desactiva.
   */
  oauth: z
    .union([
      z.boolean(),
      z.object({ callbackPort: z.number().int().positive().optional(), clientId: z.string().optional(), clientSecret: z.string().optional(), scope: z.string().optional() }),
    ])
    .optional(),
});

export type McpServerConfig =
  /** `network: "none"`: el servidor no tiene red aunque el harness sí. Nunca abre la red si el harness la cortó. */
  | { type: "stdio"; command: string; args: string[]; env: Record<string, string>; network?: "none" }
  | { type: "http"; url: string; headers: Record<string, string>; oauth?: OAuthOptions };

/** De dónde sale un servidor. Los de `project` son código del repo: se avisan al arrancar. */
export type McpSource = "user" | "project" | "local" | "flag";

export interface McpServerEntry {
  name: string;
  config: McpServerConfig;
  source: McpSource;
  file: string;
}

export interface McpConfigLoad {
  servers: McpServerEntry[];
  warnings: string[];
}

export interface McpConfigOptions {
  /** `--mcp-config`, relativos al workspace. Tienen que existir. */
  files?: string[];
  /** `--strict-mcp-config`: solo los servidores de `files`. */
  strict?: boolean;
  env?: NodeJS.ProcessEnv;
}

/** El nombre acaba en `mcp__<servidor>__<tool>`, que la API limita a [a-zA-Z0-9_-]. */
const NAME = /^[a-zA-Z0-9_-]{1,32}$/;

/**
 * Capas, de menor a mayor precedencia: usuario (`~/.harness/settings.json`) -> proyecto (`.mcp.json`) ->
 * local (`.harness/settings.local.json`) -> `--mcp-config`. Un servidor con el mismo nombre en una capa
 * posterior sustituye al anterior entero (no se fusionan campos).
 */
export function mcpConfigLayers(workspace: string): { file: string; source: McpSource; key: "mcpServers" }[] {
  return [
    { file: path.join(os.homedir(), ".harness", "settings.json"), source: "user", key: "mcpServers" },
    { file: path.join(workspace, ".mcp.json"), source: "project", key: "mcpServers" },
    { file: path.join(workspace, ".harness", "settings.local.json"), source: "local", key: "mcpServers" },
  ];
}

export function loadMcpConfig(workspace: string, o: McpConfigOptions = {}): McpConfigLoad {
  const env = o.env ?? process.env;
  const warnings: string[] = [];
  const byName = new Map<string, McpServerEntry>();
  const layers: { file: string; source: McpSource; required: boolean }[] = [
    ...(o.strict ? [] : mcpConfigLayers(workspace).map((l) => ({ ...l, required: false }))),
    ...(o.files ?? []).map((f) => ({ file: path.resolve(workspace, f), source: "flag" as const, required: true })),
  ];
  for (const { file, source, required } of layers) {
    let raw: string;
    try {
      raw = readFileSync(file, "utf8");
    } catch (e) {
      if (!required && (e as NodeJS.ErrnoException).code === "ENOENT") continue;
      throw new Error(`No se puede leer la configuración MCP ${file}: ${(e as Error).message}`);
    }
    let data: unknown;
    try {
      data = JSON.parse(raw);
    } catch (e) {
      // Un fichero roto no tumba el resto (ni el arranque); con --mcp-config sí, porque se ha pedido.
      if (required) throw new Error(`JSON inválido en ${file}: ${(e as Error).message}`);
      warnings.push(`MCP: JSON inválido en ${file}, ignorado.`);
      continue;
    }
    const servers = (data as { mcpServers?: unknown } | null)?.mcpServers;
    if (servers === undefined) continue;
    if (typeof servers !== "object" || servers === null || Array.isArray(servers)) {
      warnings.push(`MCP: "mcpServers" en ${file} no es un objeto, ignorado.`);
      continue;
    }
    for (const [name, value] of Object.entries(servers)) {
      const config = parseServer(name, value, file, env, warnings);
      if (config) byName.set(name, { name, config, source, file });
    }
  }
  return { servers: [...byName.values()], warnings };
}

function parseServer(name: string, value: unknown, file: string, env: NodeJS.ProcessEnv, warnings: string[]): McpServerConfig | null {
  const where = `servidor MCP "${name}" (${file})`;
  // Sin "__": separa servidor y tool en `mcp__<servidor>__<tool>`.
  if (!NAME.test(name) || name.includes("__")) {
    warnings.push(`Ignorado el ${where}: el nombre solo admite letras, números, "_" y "-" (máx. 32, sin "__").`);
    return null;
  }
  const type = (value as { type?: unknown } | null)?.type;
  if (type === "sse") {
    warnings.push(`Ignorado el ${where}: el transporte SSE no está soportado (usa "http").`);
    return null;
  }
  const isHttp = type === "http" || type === "streamable-http" || (type === undefined && typeof (value as { url?: unknown } | null)?.url === "string");
  const parsed = (isHttp ? HttpSchema : StdioSchema).safeParse(value);
  if (!parsed.success) {
    warnings.push(`Ignorado el ${where}: ${parsed.error.issues.map((i) => `${i.path.join(".") || "(raíz)"}: ${i.message}`).join("; ")}`);
    return null;
  }
  const missing = new Set<string>();
  const x = (s: string) => expandVars(s, env, missing);
  const xs = (r: Record<string, string>) => Object.fromEntries(Object.entries(r).map(([k, v]) => [k, x(v)]));
  let config: McpServerConfig;
  if ("url" in parsed.data) {
    const headers = xs(parsed.data.headers);
    const o = parsed.data.oauth;
    const hasAuth = Object.keys(headers).some((k) => k.toLowerCase() === "authorization");
    config = {
      type: "http",
      url: x(parsed.data.url),
      headers,
      ...(o === false || (o === undefined && hasAuth)
        ? {}
        : {
            oauth: typeof o === "object"
              ? Object.fromEntries(Object.entries({ ...o, clientSecret: o.clientSecret && x(o.clientSecret) }).filter(([, v]) => v !== undefined))
              : {},
          }),
    };
    if (!missing.size && !URL.canParse(config.url)) {
      warnings.push(`Ignorado el ${where}: URL inválida "${config.url}".`);
      return null;
    }
  } else {
    const sb = parsed.data.sandbox;
    if (sb === false) warnings.push(`El ${where} pide "sandbox": false: se ignora y corre dentro del sandbox (usa --sandbox none).`);
    config = {
      type: "stdio",
      command: x(parsed.data.command),
      args: parsed.data.args.map(x),
      env: xs(parsed.data.env),
      ...(typeof sb === "object" && sb.network === "none" ? { network: "none" as const } : {}),
    };
  }
  // Sin la variable, el servidor arrancaría con una credencial vacía: mejor no conectarlo y decir cuál falta.
  if (missing.size) {
    warnings.push(`Ignorado el ${where}: variables sin definir: ${[...missing].map((v) => `$${v}`).join(", ")}.`);
    return null;
  }
  return config;
}

/** `${VAR}` y `${VAR:-defecto}`. Lo que no tiene esa forma (`$VAR`, `$$`) se deja tal cual. */
export function expandVars(s: string, env: NodeJS.ProcessEnv, missing: Set<string>): string {
  return s.replace(/\$\{([A-Za-z_][A-Za-z0-9_]*)(?::-([^}]*))?\}/g, (_, name: string, def: string | undefined) => {
    const v = env[name];
    if (v !== undefined && v !== "") return v;
    if (def !== undefined) return def;
    missing.add(name);
    return "";
  });
}
