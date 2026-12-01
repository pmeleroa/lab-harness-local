const LOGO = [
  "██╗  ██╗ █████╗ ██████╗ ███╗   ██╗███████╗███████╗███████╗    ██╗      █████╗ ██████╗ ",
  "██║  ██║██╔══██╗██╔══██╗████╗  ██║██╔════╝██╔════╝██╔════╝    ██║     ██╔══██╗██╔══██╗",
  "███████║███████║██████╔╝██╔██╗ ██║█████╗  ███████╗███████╗    ██║     ███████║██████╔╝",
  "██╔══██║██╔══██║██╔══██╗██║╚██╗██║██╔══╝  ╚════██║╚════██║    ██║     ██╔══██║██╔══██╗",
  "██║  ██║██║  ██║██║  ██║██║ ╚████║███████╗███████║███████║    ███████╗██║  ██║██████╔╝",
  "╚═╝  ╚═╝╚═╝  ╚═╝╚═╝  ╚═╝╚═╝  ╚═══╝╚══════╝╚══════╝╚══════╝    ╚══════╝╚═╝  ╚═╝╚═════╝ ",
];

/** Degradado horizontal cian -> violeta -> magenta. */
const STOPS: [number, number, number][] = [
  [0, 210, 255],
  [140, 90, 255],
  [255, 70, 180],
];

export interface BannerOptions {
  /** Ancho del terminal: por debajo del logo se usa la versión de una línea. */
  columns?: number;
  /** Color truecolor. Desactívalo sin TTY o con NO_COLOR. */
  color?: boolean;
  subtitle?: string;
}

export function banner(o: BannerOptions = {}): string {
  const width = [...LOGO[0]!].length;
  const lines = (o.columns ?? 80) > width + 2 ? LOGO : ["▌harness"];
  const out = lines.map((l) => ` ${o.color ? gradient(l, width) : l}`);
  if (o.subtitle) out.push(` ${o.color ? `\x1b[2m${o.subtitle}\x1b[0m` : o.subtitle}`);
  return `\n${out.join("\n")}\n\n`;
}

function gradient(line: string, width: number): string {
  const chars = [...line];
  const body = chars.map((ch, i) => (ch === " " ? ch : `${rgb(i / Math.max(1, width - 1))}${ch}`)).join("");
  return `${body}\x1b[0m`;
}

function rgb(t: number): string {
  const seg = Math.min(STOPS.length - 2, Math.floor(t * (STOPS.length - 1)));
  const local = t * (STOPS.length - 1) - seg;
  const [a, b] = [STOPS[seg]!, STOPS[seg + 1]!];
  const c = a.map((v, k) => Math.round(v + (b[k]! - v) * local));
  return `\x1b[38;2;${c[0]};${c[1]};${c[2]}m`;
}
