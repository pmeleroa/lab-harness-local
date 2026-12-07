/**
 * Paleta común de la interfaz. Colores ANSI básicos: respetan el tema del terminal del usuario.
 * Cada función cierra con reset, así que no se anidan: se aplica una por fragmento.
 */
export interface Theme {
  enabled: boolean;
  accent(s: string): string;
  ok(s: string): string;
  error(s: string): string;
  warn(s: string): string;
  muted(s: string): string;
  bold(s: string): string;
  heading(s: string): string;
  code(s: string): string;
  path(s: string): string;
  url(s: string): string;
  quote(s: string): string;
  selected(s: string): string;
  /** Color estable por tool: lecturas, escrituras y Bash se distinguen de un vistazo. */
  tool(name: string): string;
}

const TOOL_COLORS: Record<string, string> = { Read: "34", Write: "33", Edit: "33", Bash: "35", Skill: "93", Agent: "96" };

export function createTheme(enabled: boolean): Theme {
  const sgr = (code: string) => (s: string) => (enabled && s ? `\x1b[${code}m${s}\x1b[0m` : s);
  return {
    enabled,
    accent: sgr("36"),
    ok: sgr("32"),
    error: sgr("31"),
    warn: sgr("33"),
    muted: sgr("2"),
    bold: sgr("1"),
    heading: sgr("1;35"),
    code: sgr("36"),
    path: sgr("34"),
    url: sgr("4;34"),
    quote: sgr("2;3"),
    selected: sgr("7"),
    tool: (name) => sgr(`1;${TOOL_COLORS[name] ?? "36"}`)(name),
  };
}

export const plain = createTheme(false);

/** Color si el stream es un TTY y no hay NO_COLOR (https://no-color.org). FORCE_COLOR lo fuerza. */
export function themeFor(stream: { isTTY?: boolean }): Theme {
  const env = process.env;
  const on = env.FORCE_COLOR ? env.FORCE_COLOR !== "0" : !!stream.isTTY && !env.NO_COLOR;
  return createTheme(on);
}
