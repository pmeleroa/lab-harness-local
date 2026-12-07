import type { McpServerState } from "../mcp/manager.js";
import { mcpToolName } from "../tools/mcp.js";
import { type Theme, plain } from "./theme.js";

const clip = (s: string, n: number) => (s.length > n ? `${s.slice(0, n - 1)}…` : s);
const SOURCE: Record<McpServerState["source"], string> = { user: "usuario", project: "proyecto", local: "local", flag: "--mcp-config" };

const target = (s: McpServerState) => (s.config.type === "stdio" ? [s.config.command, ...s.config.args].join(" ") : s.config.url);
/** Transporte, origen y, en un stdio, con qué sandbox corre (en el lab, todos dentro salvo con `--sandbox none`). */
const meta = (s: McpServerState, t: Theme) =>
  `${t.muted(`${s.config.type} · ${SOURCE[s.source]}`)}${s.config.type !== "stdio" ? "" : s.sandbox === "none" ? ` ${t.warn("· SIN sandbox")}` : t.muted(` · sandbox ${s.sandbox}`)}`;

/** Resumen de un servidor para stream-json (`mcp_status`). Sin cabeceras ni env: pueden llevar credenciales. */
export function mcpStatusOf(s: McpServerState) {
  return {
    name: s.name,
    status: s.status,
    source: s.source,
    transport: s.config.type,
    tools: s.tools.length,
    ...(s.serverInfo ? { serverInfo: s.serverInfo } : {}),
    ...(s.needsAuth ? { needsAuth: true } : {}),
    ...(s.error ? { error: s.error } : {}),
  };
}

/** Listado de /mcp: un servidor por línea con estado, transporte, origen y nº de tools; con nombre, sus tools. */
export function formatMcp(servers: McpServerState[], o: { server?: string; width?: number } = {}, t: Theme = plain): string {
  if (!servers.length) return `${t.muted("No hay servidores MCP configurados (.mcp.json, ~/.harness/settings.json o --mcp-config).")}\n`;
  const width = o.width ?? 100;
  if (o.server) {
    const s = servers.find((x) => x.name === o.server);
    if (!s) return `${t.error(`No hay ningún servidor MCP "${o.server}".`)} ${t.muted(`Configurados: ${servers.map((x) => x.name).join(", ")}`)}\n`;
    const out = ["", `  ${icon(s, t)} ${t.bold(s.name)}  ${state(s, t)}  ${meta(s, t)}`, `    ${t.muted(clip(target(s), width - 6))}`];
    if (s.error) out.push(`    ${t.error(clip(s.error, width - 6))}`);
    if (s.tools.length) {
      out.push("");
      const names = s.tools.map((x) => mcpToolName(s.name, x.name));
      const w = Math.max(...names.map((n) => n.length));
      s.tools.forEach((x, i) => {
        const desc = (x.description ?? "").split("\n")[0]!;
        out.push(`    ${t.accent(names[i]!.padEnd(w))}  ${t.muted(clip(desc, Math.max(10, width - w - 8)))}`);
      });
    }
    return `${out.join("\n")}\n`;
  }
  const nameW = Math.max(...servers.map((s) => s.name.length));
  const out = [""];
  for (const s of servers) {
    const tools = s.status === "connected" ? t.muted(`${s.tools.length} ${s.tools.length === 1 ? "tool" : "tools"}`) : "";
    out.push(`  ${icon(s, t)} ${t.bold(s.name.padEnd(nameW))}  ${state(s, t)}  ${meta(s, t)}  ${tools}`.trimEnd());
    if (s.error) out.push(`    ${t.error(clip(s.error, width - 6))}`);
  }
  const ok = servers.filter((s) => s.status === "connected").length;
  out.push("", t.muted(`  ${ok} de ${servers.length} conectados · /mcp <servidor> para ver sus tools`));
  return `${out.join("\n")}\n`;
}

function icon(s: McpServerState, t: Theme): string {
  return s.status === "connected" ? t.ok("✓") : s.status === "failed" ? t.error("✗") : t.accent("◦");
}

function state(s: McpServerState, t: Theme): string {
  if (s.needsAuth) return t.warn("necesita login");
  return s.status === "connected" ? t.ok("conectado") : s.status === "failed" ? t.error("falló") : t.accent("conectando");
}
