import readline from "node:readline";
import type { Interface } from "node:readline/promises";
import { PassThrough } from "node:stream";
import { stripVTControlCharacters } from "node:util";
import { type Theme, plain } from "./theme.js";

export interface SlashCommand {
  name: string; // con la barra: "/models"
  args?: string;
  description: string;
  /**
   * Argumentos que se reconocen, con su explicación: se proponen en el menú y se resaltan al escribirlos.
   * Como función, se evalúa en cada tecla (p.ej. las sesiones de /resume): que sea barata.
   */
  values?: Record<string, string> | (() => Record<string, string>);
  /** Los valores son prefijos de algo más largo (ids cortos): un argumento que empieza por uno es válido. */
  prefixValues?: boolean;
}

/** Una fila seleccionable del menú. */
export interface Suggestion {
  label: string;
  detail: string;
  /** La línea completa tras aceptar la sugerencia. */
  line: string;
  /** Tab añade un espacio detrás: el comando espera argumentos. */
  more: boolean;
}

/** Lo que muestra el menú: la firma del comando reconocido (si la hay) y las sugerencias. */
export interface MenuState {
  hint?: string;
  items: Suggestion[];
  /** Lo que se está escribiendo ahora mismo. Vacío => Enter envía la línea tal cual. */
  current: string;
}

const MAX_VISIBLE = 8;
const valuesRecord = (c: SlashCommand | undefined): Record<string, string> =>
  typeof c?.values === "function" ? c.values() : (c?.values ?? {});

/** Comandos que casan con lo escrito: primero por prefijo, luego por subcadena. Nada si ya hay argumentos. */
export function matchCommands(line: string, commands: SlashCommand[]): SlashCommand[] {
  if (!line.startsWith("/") || /\s/.test(line)) return [];
  const q = line.slice(1).toLowerCase();
  const prefix = commands.filter((c) => c.name.slice(1).toLowerCase().startsWith(q));
  const rest = commands.filter((c) => !prefix.includes(c) && c.name.slice(1).toLowerCase().includes(q));
  return [...prefix, ...rest];
}

/**
 * Qué proponer para la línea actual.
 *  - Escribiendo el comando: los comandos que casan, con su firma.
 *  - Comando reconocido y escribiendo argumentos: la firma fija arriba y los valores que casan con
 *    la palabra en curso. Un posicional ya dado (el modo de /mode) no se vuelve a proponer.
 */
export function suggest(line: string, commands: SlashCommand[]): MenuState | null {
  if (!line.startsWith("/")) return null;
  if (!/\s/.test(line)) {
    const items = matchCommands(line, commands).map((c) => ({
      label: c.args ? `${c.name} ${c.args}` : c.name,
      detail: c.description,
      line: c.name,
      more: !!c.args,
    }));
    return items.length ? { items, current: line } : null;
  }
  const name = line.split(/\s/, 1)[0]!;
  const cmd = commands.find((c) => c.name === name);
  if (!cmd) return null;
  const cut = Math.max(line.lastIndexOf(" "), line.lastIndexOf("\t")) + 1;
  const current = line.slice(cut);
  const given = line.slice(name.length, cut).split(/\s+/).filter(Boolean);
  const positionalGiven = given.some((g) => !g.startsWith("-"));
  const values = valuesRecord(cmd);
  const q = current.toLowerCase();
  // Por prefijo del valor y, si no, por la explicación: "/resume tests" encuentra la sesión por su prompt.
  const candidates = Object.keys(values).filter((v) => !given.includes(v) && !(positionalGiven && !v.startsWith("-")));
  const byValue = candidates.filter((v) => v.toLowerCase().startsWith(q));
  const byDetail = q ? candidates.filter((v) => !byValue.includes(v) && values[v]!.toLowerCase().includes(q)) : [];
  const items = [...byValue, ...byDetail].map((v) => ({
    label: v,
    detail: values[v] ?? "",
    line: line.slice(0, cut) + v,
    more: false,
  }));
  return { hint: `${cmd.name}${cmd.args ? ` ${cmd.args}` : ""}  ${cmd.description}`, items, current };
}

/**
 * Colorea la línea de entrada: comando conocido en verde, prefijo de uno en cian, desconocido en rojo;
 * argumentos reconocidos en cian y los que no casan con nada en amarillo. Un prefijo de un valor
 * válido (lo que se está escribiendo) no se marca.
 */
export function highlightInput(line: string, commands: SlashCommand[], t: Theme): string {
  if (!t.enabled || !line.startsWith("/")) return line;
  const [first = "", ...rest] = line.split(/(\s+)/);
  const cmd = commands.find((c) => c.name === first);
  const head = cmd ? t.ok(first) : commands.some((c) => c.name.startsWith(first)) ? t.accent(first) : t.error(first);
  const record = valuesRecord(cmd);
  const values = Object.keys(record);
  // Si los valores reconocidos incluyen posicionales (los modos de /mode), cualquier otro es un error;
  // si solo son flags (/models --all), el posicional es texto libre.
  const closed = !!cmd && (!cmd.args || values.some((v) => !v.startsWith("-")));
  const args = rest.map((tok) => {
    if (!tok || /^\s+$/.test(tok)) return tok;
    if (values.includes(tok) || (cmd?.prefixValues && values.some((v) => tok.startsWith(v)))) return t.accent(tok);
    // A medio escribir, o buscando por la explicación: no es un error mientras algo case.
    if (values.some((v) => v.startsWith(tok) || record[v]!.toLowerCase().includes(tok.toLowerCase()))) return tok;
    if (cmd && (tok.startsWith("-") || closed)) return t.warn(tok);
    return tok;
  });
  return head + args.join("");
}

/** Líneas del menú, recortadas a `width` para que nunca hagan wrap (rompería el reposicionado del cursor). */
export function menuLines(
  state: MenuState,
  selected: number,
  width: number,
  style: { selected: (s: string) => string; dim: (s: string) => string; hint?: (s: string) => string } = {
    selected: (s) => s,
    dim: (s) => s,
  },
  /** Cuántas opciones se ven a la vez; el resto se recorre con las flechas. */
  max = MAX_VISIBLE,
): string[] {
  const { items } = state;
  const clip = (s: string) => (s.length > width ? `${s.slice(0, Math.max(0, width - 1))}…` : s);
  const lines = state.hint ? [(style.hint ?? style.dim)(clip(`  ${state.hint}`))] : [];
  if (items.length === 0) return lines;
  const start = Math.min(Math.max(0, selected - max + 1), Math.max(0, items.length - max));
  const visible = items.slice(start, start + max);
  const labelWidth = Math.max(...items.map((c) => c.label.length));
  // Los valores van sangrados bajo la firma, para que se lea que son argumentos de ese comando.
  const indent = state.hint ? "    " : "  ";
  for (const [i, c] of visible.entries()) {
    const text = clip(`${indent}${c.label.padEnd(labelWidth)}  ${c.detail}`.trimEnd());
    lines.push(start + i === selected ? style.selected(text) : style.dim(text));
  }
  const more = items.length - start - visible.length;
  if (more > 0) lines.push(style.dim(clip(`${indent}… ${more} más`)));
  return lines;
}

/**
 * Menú predictivo de slash commands bajo el prompt.
 *
 * readline no permite interceptar teclas con API pública, así que el menú se interpone:
 * lee las teclas de stdin y reenvía a readline (vía `input`) solo las que no consume.
 * Con sugerencias: ↑/↓ seleccionan, Tab completa, Enter ejecuta la selección, Esc cierra el menú.
 */
export class SlashMenu {
  /** Pásalo como `input` de readline, con `terminal: true`. */
  readonly input = new PassThrough();
  /** Solo se activa en el prompt principal: no en las preguntas de permisos. */
  enabled = false;
  private rl: Interface | null = null;
  private state: MenuState | null = null;
  private selected = 0;
  private shown = 0;
  private dismissedFor: string | null = null;
  private readonly onKey = (s: string | undefined, key: readline.Key | undefined) => this.handle(s, key);

  constructor(
    private stdin: NodeJS.ReadStream,
    private out: NodeJS.WriteStream,
    private commands: SlashCommand[],
    private t: Theme = plain,
  ) {
    readline.emitKeypressEvents(stdin, { escapeCodeTimeout: 50 } as unknown as readline.Interface);
    stdin.setRawMode(true);
    stdin.on("keypress", this.onKey);
  }

  attach(rl: Interface): void {
    this.rl = rl;
    // Se registra después que el de readline: cuando corre, rl.line ya refleja la tecla.
    readline.emitKeypressEvents(this.input);
    this.input.on("keypress", () => this.update());
  }

  dispose(): void {
    this.clear();
    this.stdin.off("keypress", this.onKey);
    if (this.stdin.isTTY) this.stdin.setRawMode(false);
    this.stdin.pause();
  }

  private handle(s: string | undefined, key: readline.Key | undefined): void {
    const seq = key?.sequence ?? s ?? "";
    const items = this.state?.items ?? [];
    if (this.enabled && this.shown > 0 && key && !key.ctrl && !key.meta) {
      const sel = items[this.selected];
      switch (key.name) {
        case "up":
        case "down": {
          const n = items.length;
          if (n === 0) break;
          this.selected = (this.selected + (key.name === "up" ? n - 1 : 1)) % n;
          this.render();
          return;
        }
        case "tab":
          if (!sel) break;
          this.replaceLine(sel.more ? `${sel.line} ` : sel.line);
          this.update();
          return;
        case "escape":
          this.dismissedFor = this.rl?.line ?? null;
          this.clear();
          return;
        case "return":
        case "enter":
          // Con la palabra en curso vacía ("/models ") se envía tal cual: no se impone una sugerencia.
          if (sel && this.state?.current && this.rl?.line !== sel.line) this.replaceLine(sel.line);
          this.paint();
          this.clear();
          break;
      }
    }
    if (key?.ctrl && key.name === "c") this.clear();
    this.input.write(seq);
  }

  private update(): void {
    const line = this.rl?.line ?? "";
    if (this.dismissedFor !== null && line !== this.dismissedFor) this.dismissedFor = null;
    const state = this.enabled && this.dismissedFor === null ? suggest(line, this.commands) : null;
    const key = (st: MenuState | null) => (st ? `${st.hint}|${st.items.map((i) => i.label).join()}` : "");
    if (key(state) !== key(this.state)) this.selected = 0;
    this.state = state;
    this.paint();
    if (state) this.render();
    else this.clear();
  }

  private replaceLine(text: string): void {
    const rl = this.rl;
    if (!rl) return;
    rl.write(null, { ctrl: true, name: "e" });
    rl.write(null, { ctrl: true, name: "u" });
    rl.write(text);
  }

  /** Repinta la línea de readline (que la escribe sin color) con el resaltado. */
  private paint(): void {
    const rl = this.rl;
    if (!rl || !this.enabled || !this.t.enabled || !rl.line.startsWith("/")) return;
    const promptWidth = stripVTControlCharacters(rl.getPrompt()).length;
    // Si la línea hace wrap, la posición de inicio ya no es la columna del prompt: se deja sin color.
    if (promptWidth + rl.line.length >= (this.out.columns ?? 80)) return;
    this.out.write(`\x1b[${promptWidth + 1}G${highlightInput(rl.line, this.commands, this.t)}\x1b[K\x1b[${this.column()}G`);
  }

  private column(): number {
    return (this.rl?.getCursorPos().cols ?? 0) + 1;
  }

  private render(): void {
    if (!this.state) return this.clear();
    const lines = menuLines(this.state, this.selected, (this.out.columns ?? 80) - 1, {
      selected: this.t.selected,
      dim: this.t.muted,
      hint: this.t.accent,
    });
    if (lines.length === 0) return this.clear();
    // Cada línea en la fila siguiente, se limpia lo que quede debajo y se vuelve al cursor de readline.
    const body = lines.map((l) => `\r\n\x1b[2K${l}`).join("");
    this.out.write(`${body}\x1b[J\x1b[${lines.length}A\x1b[${this.column()}G`);
    this.shown = lines.length;
  }

  private clear(): void {
    if (this.shown === 0) return;
    this.out.write(`\x1b[1B\r\x1b[J\x1b[1A\x1b[${this.column()}G`);
    this.shown = 0;
  }
}
