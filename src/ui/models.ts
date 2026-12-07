import type { ModelInfo } from "../providers/canonical.js";
import { type Theme, plain } from "./theme.js";

export interface ModelsViewOptions {
  /** Modelo en uso: se marca con ● o se avisa si el endpoint no lo lista. */
  current?: string;
  /** Subcadena (sin distinguir mayúsculas) sobre id y nombre. */
  filter?: string;
  /** Incluye los modelos `retired`, que ya no aceptan peticiones. */
  all?: boolean;
}

/** Filtra el catálogo según las opciones. Conserva el orden del endpoint (Anthropic: más nuevos primero). */
export function selectModels(models: ModelInfo[], o: ModelsViewOptions = {}): ModelInfo[] {
  const f = o.filter?.toLowerCase();
  return models.filter(
    (m) =>
      (o.all || m.lifecycle !== "retired") &&
      (!f || m.id.toLowerCase().includes(f) || !!m.displayName?.toLowerCase().includes(f)),
  );
}

/** Opciones del selector de /model: id y, a la derecha, nombre, ventana y estado. */
export function modelOptions(models: ModelInfo[]): { value: string; label: string; description?: string }[] {
  return selectModels(models).map((m) => {
    const parts = [
      m.displayName && m.displayName !== m.id ? m.displayName : "",
      m.contextWindow ? `${tokens(m.contextWindow)} de contexto` : "",
      m.lifecycle === "deprecated" ? "deprecated" : "",
    ].filter(Boolean);
    return { value: m.id, label: m.id, ...(parts.length ? { description: parts.join(" · ") } : {}) };
  });
}

type Style = (s: string) => string;

/** Tabla de texto. Las columnas sin datos (típico tras un gateway) se omiten. Sin tema, sale en plano. */
export function formatModels(models: ModelInfo[], o: ModelsViewOptions = {}, t: Theme = plain): string {
  const rows = selectModels(models, o);
  if (rows.length === 0)
    return t.warn(o.filter ? `Ningún modelo coincide con "${o.filter}".` : "El endpoint no devolvió modelos.") + "\n";

  const lifecycle = (m: ModelInfo): Style => (m.lifecycle === "retired" ? t.error : m.lifecycle === "deprecated" ? t.warn : (s) => s);
  const cols: { head: string; get: (m: ModelInfo) => string; style?: (m: ModelInfo) => Style; right?: boolean }[] = [
    { head: "MODELO", get: (m) => m.id, style: (m) => (m.id === o.current ? t.ok : t.bold) },
    { head: "NOMBRE", get: (m) => m.displayName ?? "" },
    { head: "CONTEXTO", get: (m) => tokens(m.contextWindow), right: true },
    { head: "SALIDA", get: (m) => tokens(m.maxOutputTokens), right: true },
    { head: "PROVEEDOR", get: (m) => m.ownedBy ?? "", style: () => t.accent },
    { head: "PUBLICADO", get: (m) => m.createdAt?.slice(0, 10) ?? "", style: () => t.muted },
    { head: "ESTADO", get: (m) => (m.lifecycle && m.lifecycle !== "active" ? m.lifecycle : ""), style: lifecycle },
  ];
  const visible = cols.filter((c, i) => i === 0 || rows.some((m) => c.get(m)));
  const widths = visible.map((c) => Math.max(c.head.length, ...rows.map((m) => c.get(m).length)));
  // Se rellena antes de colorear: los códigos ANSI no deben contar en el ancho. La última columna no se rellena.
  const line = (cells: string[], style: (i: number) => Style) =>
    cells
      .map((s, i) => {
        const padded = i === cells.length - 1 ? s : visible[i]!.right ? s.padStart(widths[i]!) : s.padEnd(widths[i]!);
        return style(i)(padded);
      })
      .join("  ")
      .trimEnd();

  const out = [`  ${t.muted(line(visible.map((c) => c.head), () => (s) => s))}`];
  for (const m of rows) {
    const mark = m.id === o.current ? t.ok("●") : " ";
    out.push(`${mark} ${line(visible.map((c) => c.get(m)), (i) => visible[i]!.style?.(m) ?? ((s) => s))}`);
  }

  const retired = o.all ? 0 : selectModels(models, { ...o, all: true }).length - rows.length;
  out.push("");
  out.push(t.muted(`${rows.length} modelo${rows.length === 1 ? "" : "s"}${retired ? ` · ${retired} retirados ocultos (--all)` : ""}`));
  if (o.current && !models.some((m) => m.id === o.current))
    out.push(t.warn(`El modelo en uso (${o.current}) no aparece en el catálogo: puede ser un alias del gateway.`));
  return `${out.join("\n")}\n`;
}

function tokens(n: number | undefined): string {
  if (!n) return "";
  if (n >= 1_000_000) return `${+(n / 1_000_000).toFixed(1)}M`;
  if (n >= 1_000) return `${Math.round(n / 1_000)}k`;
  return String(n);
}
