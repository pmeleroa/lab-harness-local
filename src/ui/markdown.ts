import type { Theme } from "./theme.js";

const EXT = /\.(ts|tsx|js|jsx|mjs|cjs|json|md|py|go|rs|java|kt|rb|php|c|h|cpp|cs|sh|yml|yaml|toml|lock|css|scss|html|sql|txt|env)$/i;

/** Rutas reconocibles sin falsos positivos tipo "y/o": anclada, con extensión o con varios segmentos. */
export function isPath(s: string): boolean {
  const core = s.replace(/:\d+(:\d+)?$/, "");
  if (!/^[\w@.~/-]+$/.test(core) || !/[\w]/.test(core)) return false;
  if (!core.includes("/")) return EXT.test(core) && !core.startsWith(".");
  return /^(\/|\.{1,2}\/|~\/)/.test(core) || EXT.test(core) || core.split("/").filter(Boolean).length >= 3;
}

/**
 * Resaltado de markdown sobre texto en streaming.
 *
 * Trabaja por palabras: emite hasta el último espacio recibido y retiene solo la palabra
 * incompleta, así que el texto sigue saliendo al ritmo del modelo. Los marcadores `**` se
 * ocultan; las comillas invertidas se atenúan pero se conservan (el texto sigue siendo copiable).
 */
export class MarkdownStream {
  private pending = "";
  private lineStart = true;
  private lineMode: "heading" | "quote" | null = null;
  private inFence = false;
  private inCode = false;
  private inBold = false;

  constructor(private t: Theme) {}

  push(text: string): string {
    if (!this.t.enabled) return text;
    this.pending += text;
    const cut = Math.max(this.pending.lastIndexOf(" "), this.pending.lastIndexOf("\n"), this.pending.lastIndexOf("\t")) + 1;
    if (cut === 0) return "";
    const seg = this.pending.slice(0, cut);
    this.pending = this.pending.slice(cut);
    return this.render(seg);
  }

  /** Vacía lo retenido. Con `end`, además olvida el estado (fin de la respuesta). */
  flush(end = false): string {
    const seg = this.pending;
    this.pending = "";
    const out = seg ? this.render(seg) : "";
    if (end) {
      this.lineStart = true;
      this.lineMode = null;
      this.inFence = this.inCode = this.inBold = false;
    }
    return out;
  }

  private render(seg: string): string {
    let out = "";
    for (const tok of seg.split(/(\s+)/)) {
      if (!tok) continue;
      if (/^\s+$/.test(tok)) {
        out += tok;
        if (tok.includes("\n")) {
          this.lineStart = true;
          this.lineMode = null;
          // Código inline y negrita no cruzan líneas: un marcador sin cerrar no contamina el resto.
          this.inCode = this.inBold = false;
        }
        continue;
      }
      out += this.word(tok);
    }
    return out;
  }

  private word(w: string): string {
    const t = this.t;
    if (this.lineStart) {
      this.lineStart = false;
      if (w.startsWith("```")) {
        this.inFence = !this.inFence;
        return t.muted(w);
      }
      if (!this.inFence) {
        if (/^#{1,6}$/.test(w)) {
          this.lineMode = "heading";
          return t.muted(w);
        }
        if (w === ">") {
          this.lineMode = "quote";
          return t.muted(w);
        }
        if (/^[-*+]$/.test(w)) return t.accent("•");
        if (/^\d+[.)]$/.test(w)) return t.accent(w);
      }
    }
    if (this.inFence) return t.code(w);
    if (this.lineMode === "heading") return t.heading(w.replaceAll("**", ""));
    if (this.lineMode === "quote") return t.quote(w);
    return this.inline(w);
  }

  private inline(w: string): string {
    const t = this.t;
    if (!this.inCode && !this.inBold && !w.includes("`") && !w.includes("**")) {
      const [, lead = "", core = "", trail = ""] = w.match(/^([("'[]*)(.*?)([.,;:!?)"'\]]*)$/) ?? [];
      if (/^https?:\/\/\S+$/.test(core)) return `${lead}${t.url(core)}${trail}`;
      if (isPath(core)) return `${lead}${t.path(core)}${trail}`;
      return w;
    }
    let out = "";
    let run = "";
    const flush = () => {
      out += this.inCode ? t.code(run) : this.inBold ? t.bold(run) : run;
      run = "";
    };
    for (let i = 0; i < w.length; i++) {
      if (w[i] === "`") {
        flush();
        out += t.muted("`");
        this.inCode = !this.inCode;
      } else if (!this.inCode && w.startsWith("**", i)) {
        flush();
        this.inBold = !this.inBold;
        i++;
      } else run += w[i];
    }
    flush();
    return out;
  }
}
