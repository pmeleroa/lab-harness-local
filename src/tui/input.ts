import type { Key } from "ink";

/** La línea que se está escribiendo y dónde está el cursor (índice en `value`). */
export interface LineState {
  value: string;
  cursor: number;
}

export const emptyLine: LineState = { value: "", cursor: 0 };

const lineOf = (value: string, cursor = value.length): LineState => ({ value, cursor });

/** Inicio de la palabra anterior al cursor (Ctrl+W, Alt+←). */
function wordStart(value: string, cursor: number): number {
  let i = cursor;
  while (i > 0 && /\s/.test(value[i - 1]!)) i--;
  while (i > 0 && !/\s/.test(value[i - 1]!)) i--;
  return i;
}

function wordEnd(value: string, cursor: number): number {
  let i = cursor;
  while (i < value.length && /\s/.test(value[i]!)) i++;
  while (i < value.length && !/\s/.test(value[i]!)) i++;
  return i;
}

/**
 * Edición de la línea con las teclas de readline/emacs más comunes. Devuelve null si la tecla
 * no es de edición (Enter, Tab, flechas verticales, Esc...): la decide quien llama.
 */
export function editLine(s: LineState, input: string, key: Key): LineState | null {
  const { value, cursor } = s;
  if (key.return || key.tab || key.upArrow || key.downArrow || key.escape || key.pageUp || key.pageDown) return null;
  if (key.leftArrow) return { value, cursor: key.meta || key.ctrl ? wordStart(value, cursor) : Math.max(0, cursor - 1) };
  if (key.rightArrow) return { value, cursor: key.meta || key.ctrl ? wordEnd(value, cursor) : Math.min(value.length, cursor + 1) };
  if (key.home) return { value, cursor: 0 };
  if (key.end) return { value, cursor: value.length };
  if (key.backspace) {
    if (key.meta) {
      const start = wordStart(value, cursor);
      return { value: value.slice(0, start) + value.slice(cursor), cursor: start };
    }
    return cursor === 0 ? s : { value: value.slice(0, cursor - 1) + value.slice(cursor), cursor: cursor - 1 };
  }
  if (key.delete) return cursor === value.length ? s : { value: value.slice(0, cursor) + value.slice(cursor + 1), cursor };
  if (key.ctrl) {
    switch (input) {
      case "a":
        return { value, cursor: 0 };
      case "e":
        return { value, cursor: value.length };
      case "b":
        return { value, cursor: Math.max(0, cursor - 1) };
      case "f":
        return { value, cursor: Math.min(value.length, cursor + 1) };
      case "u":
        return { value: value.slice(cursor), cursor: 0 };
      case "k":
        return { value: value.slice(0, cursor), cursor };
      case "w": {
        const start = wordStart(value, cursor);
        return { value: value.slice(0, start) + value.slice(cursor), cursor: start };
      }
      default:
        return null;
    }
  }
  if (key.meta) {
    if (input === "b") return { value, cursor: wordStart(value, cursor) };
    if (input === "f") return { value, cursor: wordEnd(value, cursor) };
    return null;
  }
  if (!input) return null;
  return insert(s, input);
}

/** Inserta en el cursor. Los saltos de línea de Windows se normalizan; los tabuladores pasan a espacios. */
export function insert(s: LineState, text: string): LineState {
  const clean = text.replace(/\r\n?/g, "\n").replace(/\t/g, "  ");
  return { value: s.value.slice(0, s.cursor) + clean + s.value.slice(s.cursor), cursor: s.cursor + clean.length };
}

export const setLine = (value: string): LineState => lineOf(value);

/** Historial de prompts del REPL: ↑/↓ recorren lo enviado; lo que se estaba escribiendo se conserva. */
export class PromptHistory {
  private entries: string[] = [];
  private index = 0;
  private draft = "";

  push(line: string): void {
    if (line && this.entries.at(-1) !== line) this.entries.push(line);
    this.index = this.entries.length;
    this.draft = "";
  }

  /** La entrada anterior, o null si ya está en la primera. */
  prev(current: string): string | null {
    if (this.index === 0) return null;
    if (this.index === this.entries.length) this.draft = current;
    return this.entries[--this.index]!;
  }

  next(): string | null {
    if (this.index >= this.entries.length) return null;
    this.index++;
    return this.index === this.entries.length ? this.draft : this.entries[this.index]!;
  }
}
