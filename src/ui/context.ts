import os from "node:os";
import path from "node:path";
import type { Block, CanonicalRequest } from "../providers/canonical.js";
import { compact } from "./footer.js";
import { type Theme, plain } from "./theme.js";

/** Estimación sin tokenizador: ~4 caracteres por token. Se calibra contra un total real si lo hay. */
const estimate = (s: string) => Math.ceil(s.length / 4);
/** Una imagen ronda los ~1.5k tokens a resolución típica; sin dimensiones no se puede afinar más. */
const IMAGE_TOKENS = 1_600;

export type Category = "system" | "tools" | "memory" | "skills" | "conversation" | "toolResults";

export interface ContextItem {
  label: string;
  tokens: number;
}

/** Algo concreto de la conversación que ocupa sitio: un resultado de tool, un prompt, una respuesta. */
export interface HeavyItem extends ContextItem {
  kind: "tool_result" | "prompt" | "reply" | "tool_call" | "thinking" | "image" | "skill";
  /** Posición del mensaje en la conversación (1 = el primero). */
  message: number;
}

export interface ContextBreakdown {
  categories: Record<Category, number>;
  tools: ContextItem[];
  memory: ContextItem[];
  /** Catálogo de skills del system prompt y cada skill cargada en la conversación. */
  skills: ContextItem[];
  /** Desglose de la conversación por tipo de bloque. */
  conversation: ContextItem[];
  /** Resultados de tools agrupados por tool. */
  toolResultsByTool: ContextItem[];
  heaviest: HeavyItem[];
  messages: number;
  /** Tokens reservados para la respuesta (max_tokens). */
  reserved: number;
}

const MEMORY_RE = /<project_instructions path="([^"]+)">\n([\s\S]*?)\n<\/project_instructions>/g;
/** El catálogo de skills del system prompt, con su cabecera (ver skills/loader.ts). */
const CATALOG_RE = /# Skills\n[\s\S]*?<available_skills>\n([\s\S]*?)\n<\/available_skills>/;
/** Una skill cargada en la conversación, por la tool Skill o con /nombre. */
const SKILL_RE = /^<skill name="([^"]+)">/;

/** Desglosa la petición que se enviaría al modelo: qué hay en el contexto y cuánto pesa cada cosa. */
export function analyzeContext(req: CanonicalRequest, workspace?: string): ContextBreakdown {
  // Memoria: los AGENTS.md / CLAUDE.md van dentro del system prompt; se separan para verlos aparte.
  const memory: ContextItem[] = [];
  const skills: ContextItem[] = [];
  let system = 0;
  for (const part of req.system) {
    let rest = part.text;
    for (const m of part.text.matchAll(MEMORY_RE)) {
      memory.push({ label: displayPath(m[1]!, workspace), tokens: estimate(m[0]) });
      rest = rest.replace(m[0], "");
    }
    const catalog = CATALOG_RE.exec(rest);
    if (catalog) {
      const n = catalog[1]!.split("\n").length;
      skills.push({ label: `Catálogo (${n} skill${n === 1 ? "" : "s"})`, tokens: estimate(catalog[0]) });
      rest = rest.replace(catalog[0], "");
    }
    system += estimate(rest);
  }

  // Las de un servidor MCP pueden ser decenas: van juntas, una fila por servidor.
  const toolTokens = new Map<string, { tokens: number; n: number }>();
  for (const t of req.tools) {
    const server = /^mcp__(.+?)__/.exec(t.name)?.[1];
    const label = server ? `MCP ${server}` : t.name;
    const cur = toolTokens.get(label) ?? { tokens: 0, n: 0 };
    toolTokens.set(label, { tokens: cur.tokens + estimate(JSON.stringify({ name: t.name, description: t.description, input_schema: t.inputSchema })), n: cur.n + 1 });
  }
  const tools = [...toolTokens]
    .map(([label, v]) => ({ label: label.startsWith("MCP ") ? `${label} (${v.n} ${v.n === 1 ? "tool" : "tools"})` : label, tokens: v.tokens }))
    .sort((a, b) => b.tokens - a.tokens);

  const conv = { prompts: 0, replies: 0, thinking: 0, calls: 0, images: 0 };
  const byTool = new Map<string, number>();
  const calls = new Map<string, { name: string; input: unknown }>();
  const heaviest: HeavyItem[] = [];
  let toolResults = 0;

  req.messages.forEach((m, i) => {
    for (const b of m.content) {
      const n = blockTokens(b);
      const at = i + 1;
      switch (b.type) {
        case "text": {
          const skill = m.role === "user" ? SKILL_RE.exec(b.text) : null;
          if (skill) {
            skills.push({ label: `${skill[1]} · cargada con /${skill[1]} (msg ${at})`, tokens: n });
            heaviest.push({ kind: "skill", label: `skill ${skill[1]}`, tokens: n, message: at });
            break;
          }
          if (m.role === "user") conv.prompts += n;
          else conv.replies += n;
          heaviest.push({ kind: m.role === "user" ? "prompt" : "reply", label: snippet(b.text), tokens: n, message: at });
          break;
        }
        case "thinking":
        case "redacted_thinking":
          conv.thinking += n;
          heaviest.push({ kind: "thinking", label: "razonamiento", tokens: n, message: at });
          break;
        case "tool_use":
          conv.calls += n;
          calls.set(b.id, { name: b.name, input: b.input });
          heaviest.push({ kind: "tool_call", label: `${b.name} ${describeInput(b.input, workspace)}`.trim(), tokens: n, message: at });
          break;
        case "tool_result": {
          const call = calls.get(b.tool_use_id);
          const skill = SKILL_RE.exec(b.content);
          if (skill && call?.name === "Skill") {
            skills.push({ label: `${skill[1]} · cargada por el modelo (msg ${at})`, tokens: n });
            heaviest.push({ kind: "skill", label: `skill ${skill[1]}`, tokens: n, message: at });
            break;
          }
          toolResults += n;
          // Los informes de subagentes, por tipo: Agent(explore), Agent(general)…
          const type = call?.name === "Agent" ? (call.input as { subagent_type?: unknown }).subagent_type : undefined;
          const name = typeof type === "string" ? `Agent(${type})` : (call?.name ?? "?");
          byTool.set(name, (byTool.get(name) ?? 0) + n);
          const what = call ? `${call.name} ${describeInput(call.input, workspace)}`.trim() : "resultado";
          heaviest.push({ kind: "tool_result", label: b.is_error ? `${what} (error)` : what, tokens: n, message: at });
          break;
        }
        case "image":
          conv.images += n;
          heaviest.push({ kind: "image", label: `imagen ${b.mediaType}`, tokens: n, message: at });
          break;
      }
    }
  });

  const conversation = [
    { label: "Prompts del usuario", tokens: conv.prompts },
    { label: "Respuestas", tokens: conv.replies },
    { label: "Llamadas a tools", tokens: conv.calls },
    { label: "Razonamiento", tokens: conv.thinking },
    { label: "Imágenes", tokens: conv.images },
  ].filter((x) => x.tokens > 0);

  return {
    categories: {
      system,
      tools: tools.reduce((a, t) => a + t.tokens, 0),
      memory: memory.reduce((a, t) => a + t.tokens, 0),
      skills: skills.reduce((a, t) => a + t.tokens, 0),
      conversation: conversation.reduce((a, t) => a + t.tokens, 0),
      toolResults,
    },
    tools,
    memory,
    skills,
    conversation,
    toolResultsByTool: [...byTool].map(([label, tokens]) => ({ label, tokens })).sort((a, b) => b.tokens - a.tokens),
    heaviest: heaviest.sort((a, b) => b.tokens - a.tokens).slice(0, 5),
    messages: req.messages.length,
    reserved: req.maxTokens,
  };
}

export const totalOf = (b: ContextBreakdown) => Object.values(b.categories).reduce((a, n) => a + n, 0);

/** Reescala las estimaciones para que sumen un total medido (count_tokens o el último turno). */
export function calibrate(b: ContextBreakdown, measured: number): ContextBreakdown {
  const est = totalOf(b);
  if (!measured || !est) return b;
  const k = measured / est;
  const scale = <T extends ContextItem>(xs: T[]) => xs.map((x) => ({ ...x, tokens: Math.round(x.tokens * k) }));
  const categories = Object.fromEntries(
    Object.entries(b.categories).map(([c, n]) => [c, Math.round(n * k)]),
  ) as Record<Category, number>;
  return {
    ...b,
    categories,
    tools: scale(b.tools),
    memory: scale(b.memory),
    skills: scale(b.skills),
    conversation: scale(b.conversation),
    toolResultsByTool: scale(b.toolResultsByTool),
    heaviest: scale(b.heaviest),
  };
}

function blockTokens(b: Block): number {
  switch (b.type) {
    case "text":
      return estimate(b.text);
    case "thinking":
      return estimate(b.thinking);
    case "redacted_thinking":
      return estimate(b.data);
    case "tool_use":
      return estimate(b.name + JSON.stringify(b.input));
    case "tool_result":
      return estimate(b.content);
    case "image":
      return IMAGE_TOKENS;
  }
}

function displayPath(p: string, workspace?: string): string {
  if (workspace && (p === workspace || p.startsWith(workspace + path.sep))) return `./${path.relative(workspace, p)}`;
  const home = os.homedir();
  return p.startsWith(home + path.sep) ? `~/${path.relative(home, p)}` : p;
}

function describeInput(input: unknown, workspace?: string): string {
  const o = (input ?? {}) as Record<string, unknown>;
  if (typeof o.file_path === "string") return displayPath(o.file_path, workspace);
  if (typeof o.command === "string") return snippet(o.command, 50);
  if (typeof o.pattern === "string") return snippet(o.pattern, 50);
  if (typeof o.subagent_type === "string") return `${o.subagent_type} · ${snippet(String(o.description ?? ""), 40)}`;
  return "";
}

function snippet(s: string, n = 48): string {
  const one = s.replace(/\s+/g, " ").trim();
  return one.length > n ? `${one.slice(0, n - 1)}…` : `${one}`;
}

// ---------------------------------------------------------------------------
// Vista

type RGB = [number, number, number];

/** Un color por categoría, compartido entre la rejilla, la leyenda y el detalle. */
const PALETTE: Record<Category | "free" | "reserved", RGB> = {
  system: [190, 195, 210],
  tools: [97, 175, 239],
  memory: [229, 192, 123],
  skills: [152, 214, 121],
  conversation: [86, 212, 221],
  toolResults: [211, 138, 234],
  free: [90, 90, 100],
  reserved: [95, 100, 115],
};

const LABELS: Record<Category | "free" | "reserved", string> = {
  system: "System prompt",
  tools: "Definiciones de tools",
  memory: "Memoria (AGENTS.md)",
  skills: "Skills",
  conversation: "Conversación",
  toolResults: "Resultados de tools",
  free: "Libre",
  reserved: "Reserva para la respuesta",
};

export type ContextSource = "count_tokens" | "último turno" | "estimado";

export interface ContextViewOptions {
  model: string;
  contextWindow: number;
  source: ContextSource;
  width?: number;
}

/**
 * Celdas de la rejilla (100 = 1 % cada una) por el método del mayor resto, para que sumen
 * exactamente 100. Una categoría con algo de contenido siempre recibe al menos una celda.
 */
export function gridCells(parts: [string, number][], total: number, cells = 100): string[] {
  if (total <= 0) return Array(cells).fill("free");
  const raw = parts.map(([k, n]) => ({ k, exact: (n / total) * cells }));
  const alloc = raw.map((r) => ({ k: r.k, n: Math.floor(r.exact), rem: r.exact - Math.floor(r.exact), has: r.exact > 0 }));
  for (const a of alloc) if (a.has && a.n === 0) a.n = 1;
  let left = cells - alloc.reduce((s, a) => s + a.n, 0);
  for (const a of [...alloc].sort((x, y) => y.rem - x.rem)) {
    if (left <= 0) break;
    a.n++;
    left--;
  }
  // Si los mínimos de 1 celda se pasaron de 100, se recorta de la categoría más grande.
  while (left < 0) {
    const big = alloc.reduce((m, a) => (a.n > m.n ? a : m));
    big.n--;
    left++;
  }
  return alloc.flatMap((a) => Array(a.n).fill(a.k));
}

export function formatContext(b: ContextBreakdown, o: ContextViewOptions, t: Theme = plain): string {
  const color = (k: keyof typeof PALETTE) => (s: string) =>
    t.enabled ? `\x1b[38;2;${PALETTE[k].join(";")}m${s}\x1b[0m` : s;
  const used = totalOf(b);
  const window = Math.max(o.contextWindow, used);
  const reserved = Math.min(b.reserved, Math.max(0, window - used));
  const free = Math.max(0, window - used - reserved);
  const pct = (n: number) => `${((n / window) * 100).toFixed(1)}%`;
  const usedPct = used / window;
  const tone = usedPct >= 0.8 ? t.error : usedPct >= 0.5 ? t.warn : t.ok;

  const order: (Category | "free" | "reserved")[] = ["system", "tools", "memory", "skills", "conversation", "toolResults", "free", "reserved"];
  const amounts: Record<string, number> = { ...b.categories, free, reserved };
  const cells = gridCells(order.map((k) => [k, amounts[k]!]), window);
  const glyph = (k: string) => (k === "free" ? t.muted("·") : k === "reserved" ? color("reserved")("▨") : color(k as Category)("■"));
  const grid: string[] = [];
  for (let r = 0; r < 10; r++) grid.push(cells.slice(r * 10, r * 10 + 10).map(glyph).join(" "));

  const source = { count_tokens: "exacto (count_tokens)", "último turno": "medido en el último turno", estimado: "estimado (~4 caracteres/token)" }[o.source];
  const legend = [
    `${t.bold("Contexto")}  ${t.accent(o.model)}`,
    `${tone(t.bold(compact(used)))}${t.muted(` / ${compact(window)} tokens · `)}${tone(t.bold(`${Math.round(usedPct * 100)}%`))}`,
    t.muted(`${b.messages} mensajes · ${source}`),
    "",
    ...order
      .filter((k) => amounts[k]! > 0 || k === "free")
      .map((k) => {
        const icon = k === "free" ? t.muted("·") : k === "reserved" ? color("reserved")("▨") : color(k as Category)("■");
        const label = k === "free" || k === "reserved" ? t.muted(LABELS[k].padEnd(26)) : LABELS[k].padEnd(26);
        return `${icon} ${label}${t.bold(compact(amounts[k]!).padStart(6))}  ${t.muted(pct(amounts[k]!).padStart(6))}`;
      }),
  ];

  const out: string[] = [""];
  // Leyenda a la derecha de la rejilla si cabe (19 + 4 + ~44 columnas); si no, debajo.
  if ((o.width ?? 100) >= 70) {
    for (let r = 0; r < Math.max(grid.length, legend.length); r++) out.push(`  ${grid[r] ?? " ".repeat(19)}    ${legend[r] ?? ""}`.trimEnd());
  } else {
    out.push(...grid.map((g) => `  ${g}`), "", ...legend.map((l) => `  ${l}`));
  }

  const section = (title: string, k: Category | null, rows: ContextItem[]) => {
    if (!rows.length) return;
    out.push("", `  ${k ? color(k)("■") : t.accent("▸")} ${t.bold(title)}`);
    const w = Math.max(...rows.map((r) => r.label.length));
    for (const r of rows) out.push(`    ${t.muted("└")} ${r.label.padEnd(w)}  ${t.bold(compact(r.tokens).padStart(6))}`);
  };
  section("Memoria", "memory", b.memory);
  section("Skills", "skills", b.skills);
  section("Definiciones de tools", "tools", b.tools);
  section("Conversación", "conversation", b.conversation);
  section("Resultados de tools, por tool", "toolResults", b.toolResultsByTool);

  if (b.heaviest.length) {
    out.push("", `  ${t.accent("▸")} ${t.bold("Lo que más ocupa")}`);
    const kind: Record<HeavyItem["kind"], string> = {
      tool_result: "resultado",
      prompt: "prompt",
      reply: "respuesta",
      tool_call: "llamada",
      thinking: "thinking",
      image: "imagen",
      skill: "skill",
    };
    const w = Math.min(52, Math.max(...b.heaviest.map((h) => h.label.length)));
    b.heaviest.forEach((h, i) => {
      const label = h.label.length > w ? `${h.label.slice(0, w - 1)}…` : h.label.padEnd(w);
      const tag = t.muted(`${kind[h.kind].padEnd(9)} msg ${String(h.message).padStart(3)}`);
      out.push(`    ${t.muted(`${i + 1}.`)} ${tag}  ${label}  ${t.bold(compact(h.tokens).padStart(6))}  ${t.muted(pct(h.tokens).padStart(6))}`);
    });
  }

  if (usedPct >= 0.5)
    out.push("", `  ${t.warn("!")} ${t.muted("El contexto pasa del")} ${tone(`${Math.round(usedPct * 100)}%`)}${t.muted(". ")}${t.code("/clear")}${t.muted(" empieza de cero; la sesión actual se puede retomar con /resume.")}`);
  return `${out.join("\n")}\n`;
}
