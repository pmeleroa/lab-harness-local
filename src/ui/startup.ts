import type { Theme } from "./theme.js";

export interface Counts {
  total: number;
  /** Cuántos de `total` vienen de settings o carpetas del proyecto (contenido del repo). */
  project: number;
}

export interface StartupCounts {
  skills: Counts;
  agents: Counts;
  hooks: Counts;
  /** Servidores MCP conectados; `project`, los de .mcp.json. */
  mcp: Counts;
}

const LABELS: [keyof StartupCounts, string, string][] = [
  ["skills", "skill", "skills"],
  ["agents", "agente", "agentes"],
  ["hooks", "hook", "hooks"],
  ["mcp", "servidor MCP", "servidores MCP"],
];

/**
 * Una línea con lo cargado por tipo: `▌ 3 skills · 2 agentes · 4 hooks   ⚑ 3 de proyecto`.
 * Sin nombres: el detalle está en /skills, /agents y en la configuración. Vacío si no hay nada que mostrar.
 */
export function startupLine(c: StartupCounts, t: Theme): string {
  const parts = LABELS.filter(([k]) => c[k].total > 0).map(([k, one, many]) => {
    const n = c[k].total;
    return `${t.bold(t.accent(String(n)))} ${t.muted(n === 1 ? one : many)}`;
  });
  if (!parts.length) return "";
  const project = LABELS.reduce((n, [k]) => n + c[k].project, 0);
  const flag = project > 0 ? `   ${t.warn(`⚑ ${project} de proyecto`)}` : "";
  return `${t.accent("▌")} ${parts.join(t.muted(" · "))}${flag}\n`;
}
