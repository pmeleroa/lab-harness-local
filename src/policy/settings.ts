import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { z } from "zod";
import type { PermissionMode, RuleSet } from "./engine.js";
import { parseRule } from "./rules.js";
import type { SandboxChoice } from "./sandbox/index.js";

const HookEntrySchema = z.object({
  /** Nombre de tool exacto o varios separados por "|". Sin matcher (o "*"), todas las tools. */
  matcher: z.string().optional(),
  /** Se ejecuta con `sh -c`, dentro del sandbox. */
  command: z.string().min(1),
  timeoutMs: z.number().int().positive().optional(),
});

export type HookEntry = z.infer<typeof HookEntrySchema>;
export type HookEvent = "PreToolUse" | "PostToolUse";
export type HookConfig = Partial<Record<HookEvent, HookEntry[]>>;

const SettingsSchema = z.object({
  hooks: z
    .object({
      PreToolUse: z.array(HookEntrySchema).optional(),
      PostToolUse: z.array(HookEntrySchema).optional(),
    })
    .optional(),
  permissions: z
    .object({
      allow: z.array(z.string()).default([]),
      ask: z.array(z.string()).default([]),
      deny: z.array(z.string()).default([]),
      defaultMode: z.enum(["default", "acceptEdits", "plan", "bypass"]).optional(),
      additionalDirectories: z.array(z.string()).default([]),
    })
    .default({ allow: [], ask: [], deny: [], additionalDirectories: [] }),
  sandbox: z
    .object({
      mode: z.enum(["auto", "bwrap", "seatbelt", "none"]).optional(),
      network: z.enum(["none", "host"]).optional(),
    })
    .optional(),
  /** Modelo por defecto. `/model` lo escribe en la capa de usuario. */
  model: z.string().optional(),
  mcp: z
    .object({
      /** Tools MCP de solo lectura, con la sintaxis de las reglas: las únicas permitidas en modo plan. */
      readOnly: z.array(z.string()).default([]),
      /**
       * Carga diferida de schemas MCP: "auto" (defecto) cuando las definiciones MCP pasan del 10 % de la ventana;
       * true, siempre; false, nunca.
       */
      deferTools: z.union([z.boolean(), z.literal("auto")]).optional(),
    })
    .optional(),
  /** Endpoint del modelo: chat completions (Ollama, vLLM...) o Messages API. Solo en la capa de usuario. */
  provider: z
    .object({
      /** Protocolo: "openai" (chat completions, por defecto en el lab) o "anthropic" (Messages API). */
      type: z.enum(["anthropic", "openai"]).optional(),
      baseURL: z.string().url().optional(),
      /** Variable de entorno con la clave. Nunca la clave en el fichero. */
      apiKeyEnv: z.string().optional(),
      auth: z.enum(["x-api-key", "bearer"]).optional(),
      headers: z.record(z.string(), z.string()).optional(),
      /** false si el backend no soporta cache_control. */
      cache: z.boolean().optional(),
      contextWindow: z.number().int().positive().optional(),
    })
    .optional(),
});

export type ProviderSettings = NonNullable<z.infer<typeof SettingsSchema>["provider"]>;
export type ProviderType = NonNullable<ProviderSettings["type"]>;

export interface LoadedSettings {
  /** Reglas del proyecto: `.harness/settings.json` y `.harness/settings.local.json`. */
  rules: RuleSet;
  /** Reglas de `~/.harness/settings.json`: el registro `approval` las distingue con `ruleSource: "user"`. */
  userRules: RuleSet;
  mode?: PermissionMode;
  sandbox: { mode?: SandboxChoice; network?: "none" | "host" };
  /** Hooks de usuario y de proyecto, en ese orden. Los de proyecto son código del repositorio (dentro del sandbox). */
  hooks: HookConfig;
  /** Cuántos de `hooks` vienen del proyecto. */
  projectHooks: number;
  model?: string;
  provider: ProviderSettings;
  additionalDirs: string[];
  mcpReadOnly: string[];
  mcpDeferTools: boolean | "auto";
  warnings: string[];
  /** El `.harness/settings.json` del proyecto, si existe. */
  file?: string;
  /** Ficheros leídos, de menor a mayor precedencia. */
  sources: string[];
}

/** `.harness/settings.json` del proyecto. */
export const settingsFile = (workspace: string) => path.join(workspace, ".harness", "settings.json");
/** La capa de usuario: `~/.harness/settings.json`. Fuera de cualquier workspace, y el agente no la puede escribir. */
export const userSettingsFile = () => path.join(os.homedir(), ".harness", "settings.json");

/** Capas, de menor a mayor precedencia: usuario -> proyecto -> proyecto local (no versionado). */
export function settingsPaths(workspace: string): string[] {
  return [userSettingsFile(), settingsFile(workspace), path.join(workspace, ".harness", "settings.local.json")];
}

/**
 * Lee las tres capas. No hay ningún `deny` implícito: lo que no esté escrito en ellas o en `--deny` no se deniega.
 * Un repositorio no puede escalarse a sí mismo: ni ponerse en `bypass`, ni desactivar el sandbox, ni abrir la red
 * (puede cortarla, nunca abrirla), ni cambiar el endpoint del modelo, ni marcar tools MCP de solo lectura. Todo eso
 * solo vale en la capa de usuario, o con su flag.
 */
export function loadSettings(workspace: string): LoadedSettings {
  const out: LoadedSettings = {
    rules: { allow: [], ask: [], deny: [] },
    userRules: { allow: [], ask: [], deny: [] },
    sandbox: {},
    hooks: {},
    projectHooks: 0,
    provider: {},
    additionalDirs: [],
    mcpReadOnly: [],
    mcpDeferTools: "auto",
    warnings: [],
    sources: [],
  };
  for (const [layer, file] of settingsPaths(workspace).entries()) {
    const isUser = layer === 0;
    let raw: string;
    try {
      raw = readFileSync(file, "utf8");
    } catch {
      continue;
    }
    const parsed = SettingsSchema.safeParse(JSON.parse(raw));
    if (!parsed.success) throw new Error(`Invalid settings in ${file}: ${parsed.error.message}`);
    const s = parsed.data;
    const p = s.permissions;
    for (const r of [...p.allow, ...p.ask, ...p.deny]) parseRule(r); // una regla mal escrita falla al arrancar, no al evaluarla
    if (layer === 1) out.file = file;
    out.sources.push(file);
    // Las reglas se acumulan: un deny de usuario no lo puede anular un proyecto.
    const rules = isUser ? out.userRules : out.rules;
    rules.allow.push(...p.allow);
    rules.ask.push(...p.ask);
    rules.deny.push(...p.deny);
    out.additionalDirs.push(...p.additionalDirectories.map((d) => path.resolve(workspace, d)));
    if (p.defaultMode === "bypass" && !isUser) out.warnings.push(`Ignored defaultMode "bypass" from ${file}: use --permission-mode bypass or ~/.harness/settings.json.`);
    else if (p.defaultMode) out.mode = p.defaultMode;
    const sb = s.sandbox;
    if (sb?.mode === "none" && !isUser) out.warnings.push(`Ignored sandbox.mode "none" from ${file}: use --sandbox none or ~/.harness/settings.json.`);
    else if (sb?.mode) out.sandbox.mode = sb.mode;
    // Un proyecto puede restringir la red, no abrirla.
    if (sb?.network && (isUser || sb.network === "none")) out.sandbox.network = sb.network;
    if (s.model) out.model = s.model;
    // Abre tools en modo plan: un repo no puede declararlas por su cuenta (settings.local no se versiona).
    if (s.mcp?.readOnly.length && layer === 1) out.warnings.push(`Ignored "mcp.readOnly" from ${file}: only allowed in user or local settings.`);
    else if (s.mcp) out.mcpReadOnly.push(...s.mcp.readOnly);
    if (s.mcp?.deferTools !== undefined) out.mcpDeferTools = s.mcp.deferTools;
    // Un repo no puede redirigir las peticiones (y tu clave) a otro endpoint.
    if (s.provider && !isUser) out.warnings.push(`Ignored "provider" from ${file}: endpoint and credentials are only read from ~/.harness/settings.json.`);
    else if (s.provider) out.provider = s.provider;
    // Los hooks se acumulan en orden de capa: los de usuario corren primero.
    if (s.hooks) {
      const pre = s.hooks.PreToolUse ?? [];
      const post = s.hooks.PostToolUse ?? [];
      if (pre.length) out.hooks.PreToolUse = [...(out.hooks.PreToolUse ?? []), ...pre];
      if (post.length) out.hooks.PostToolUse = [...(out.hooks.PostToolUse ?? []), ...post];
      if (!isUser) out.projectHooks += pre.length + post.length;
    }
  }
  return out;
}

/**
 * Guarda el modelo por defecto en la capa de usuario, conservando el resto del fichero. Lo escribe el harness, no una
 * tool del agente: el motor deniega cualquier escritura del agente en `~/.harness`. Devuelve el fichero de proyecto que
 * lo seguiría anulando, si lo hay.
 */
export function saveUserModel(workspace: string, model: string): { file: string; overriddenBy?: string } {
  const [user, ...project] = settingsPaths(workspace) as [string, ...string[]];
  let data: Record<string, unknown> = {};
  try {
    data = JSON.parse(readFileSync(user, "utf8")) as Record<string, unknown>;
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code !== "ENOENT") throw new Error(`Cannot update ${user}: ${(e as Error).message}`);
  }
  data.model = model;
  mkdirSync(path.dirname(user), { recursive: true });
  writeFileSync(user, `${JSON.stringify(data, null, 2)}\n`);
  const overriddenBy = project.reverse().find((f) => {
    try {
      return typeof (JSON.parse(readFileSync(f, "utf8")) as { model?: unknown }).model === "string";
    } catch {
      return false;
    }
  });
  return { file: user, ...(overriddenBy ? { overriddenBy } : {}) };
}

export const PERMISSION_MODES = new Set<string>(["default", "acceptEdits", "plan", "bypass"]);
export const SANDBOX_CHOICES = new Set<string>(["auto", "bwrap", "seatbelt", "none"]);
