import type { Harness } from "../index.js";
import type { HookConfig } from "../policy/settings.js";
import { type Theme, plain } from "./theme.js";

export interface HeaderOptions {
  /** La red pedida: `none` con `--no-network` o desde settings. */
  network: "none" | "host";
  hooks: HookConfig;
  /** Si el proyecto tiene `.harness/settings.json`. */
  projectSettings: boolean;
}

/**
 * Lo que el harness dice al arrancar, en el modo texto y en la TUI: dónde trabaja, qué sesión, modelo, modo y sandbox,
 * y lo que lo amplía sin tocar su código y es contenido del repositorio (skills, subagentes, hooks y servidores MCP).
 */
export function startupHeader(h: Harness, o: HeaderOptions, t: Theme = plain): string {
  const sandbox = h.bash.sandboxName;
  const out = [
    `${t.muted("workspace:")} ${t.path(h.workspace)}`,
    `${t.muted("sesión:")} ${h.session.id}`,
    `${t.muted("modelo:")} ${t.accent(h.model)}`,
    `${t.muted("modo:")} ${t.accent(h.policy.mode)}${o.projectSettings ? "" : t.muted(" (sin .harness/settings.json: ningún deny)")}`,
    `${t.muted("sandbox:")} ${sandbox}${o.network !== "none" ? "" : sandbox === "none" ? " (--no-network no tiene efecto sin sandbox)" : ", sin red"}`,
  ];
  if (h.skills.length) out.push(`${t.muted("skills:")} ${h.skills.map((s) => (s.modelInvocable ? s.name : `${s.name} (no invocable)`)).join(", ")}`);
  // Los tipos de .harness/agents son contenido del repositorio: instrucciones y tools que el modelo puede lanzar.
  if (h.agents.length)
    out.push(
      `${t.muted("subagentes:")} ${h.agents.map((a) => (a.source === "proyecto" ? `${a.name} (del proyecto)` : a.source === "usuario" ? `${a.name} (de usuario)` : a.name)).join(", ")}`,
    );
  const hookList = (["PreToolUse", "PostToolUse"] as const).flatMap((ev) => (o.hooks[ev] ?? []).map((x) => `${ev}${x.matcher ? `(${x.matcher})` : ""}: ${x.command}`));
  if (hookList.length) {
    out.push(`${t.muted("hooks")} ${sandbox === "none" ? t.warn("(SIN sandbox)") : t.muted("(dentro del sandbox)")}${t.muted(":")}`);
    for (const x of hookList) out.push(`  ${x}`);
  }
  // Los servidores MCP son procesos que el harness ya ha lanzado: qué se ejecuta, con cuántas tools y con qué sandbox.
  for (const s of h.mcp.servers()) {
    const target = s.config.type === "stdio" ? [s.config.command, ...s.config.args].join(" ") : s.config.url;
    const box =
      s.config.type !== "stdio"
        ? "http"
        : s.sandbox === "none"
          ? t.warn("SIN sandbox")
          : `sandbox ${s.sandbox}${o.network === "none" || s.config.network === "none" ? ", sin red" : ""}`;
    out.push(`${t.muted("mcp:")} ${s.name} (${target}) ${s.status === "connected" ? `${s.tools.length} tools` : "no conectado"}, ${box}`);
  }
  return `${out.join("\n")}\n`;
}
