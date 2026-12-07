import { describe, expect, it } from "vitest";
import { MarkdownStream, isPath } from "../src/ui/markdown.js";
import { type SlashCommand, highlightInput } from "../src/ui/slash-menu.js";
import { type Theme, createTheme, plain } from "../src/ui/theme.js";

/** Tema que envuelve cada estilo en <nombre>…</nombre>: los tests leen qué se reconoció. */
const tagged: Theme = (() => {
  const base = createTheme(true);
  const t = { ...base } as Record<string, unknown>;
  for (const k of Object.keys(base)) {
    if (k === "enabled") continue;
    t[k] = k === "tool" ? (s: string) => `<tool>${s}</tool>` : (s: string) => (s ? `<${k}>${s}</${k}>` : s);
  }
  return t as unknown as Theme;
})();

/** Simula el streaming troceando el texto en chunks de tamaño fijo. */
function stream(text: string, size = 3): string {
  const md = new MarkdownStream(tagged);
  let out = "";
  for (let i = 0; i < text.length; i += size) out += md.push(text.slice(i, i + size));
  return out + md.flush(true);
}

describe("MarkdownStream", () => {
  it("resalta código inline, negrita, rutas y URLs aunque lleguen troceados", () => {
    expect(stream("Ejecuta `npm test` en **src/cli.ts** o ve a https://x.dev/doc.")).toBe(
      "Ejecuta <muted>`</muted><code>npm</code> <code>test</code><muted>`</muted> en <bold>src/cli.ts</bold> o ve a <url>https://x.dev/doc</url>.",
    );
    expect(stream("Mira src/ui/theme.ts:12, no y/o.")).toBe("Mira <path>src/ui/theme.ts:12</path>, no y/o.");
  });

  it("reconoce títulos, listas, citas y bloques de código", () => {
    const out = stream("## Plan\n- uno\n> nota\n```ts\nconst a = 1;\n```\nfin");
    expect(out).toBe(
      "<muted>##</muted> <heading>Plan</heading>\n<accent>•</accent> uno\n<muted>></muted> <quote>nota</quote>\n" +
        "<muted>```ts</muted>\n<code>const</code> <code>a</code> <code>=</code> <code>1;</code>\n<muted>```</muted>\nfin",
    );
  });

  it("un marcador sin cerrar no contamina la línea siguiente", () => {
    expect(stream("a `b\nc")).toBe("a <muted>`</muted><code>b</code>\nc");
  });

  it("sin color no retiene nada", () => {
    const md = new MarkdownStream(plain);
    expect(md.push("hol")).toBe("hol");
  });

  it("isPath evita falsos positivos", () => {
    expect(["./a", "~/x/y", "/etc/hosts", "src/a/b", "a.ts", "package.json:3"].every(isPath)).toBe(true);
    expect(["y/o", "e.g.", "hola", ".env", "1/2"].some(isPath)).toBe(false);
  });
});

describe("highlightInput", () => {
  const cmds: SlashCommand[] = [
    { name: "/mode", args: "<m>", description: "", values: { plan: "", bypass: "" } },
    { name: "/models", args: "[filtro] [--all]", description: "", values: { "--all": "" } },
    { name: "/exit", description: "" },
  ];
  const h = (l: string) => highlightInput(l, cmds, tagged);

  it("colorea comandos conocidos, prefijos y desconocidos", () => {
    expect(h("/models")).toBe("<ok>/models</ok>");
    expect(h("/mod")).toBe("<accent>/mod</accent>");
    expect(h("/zzz")).toBe("<error>/zzz</error>");
    expect(h("hola /models")).toBe("hola /models");
  });

  it("resalta argumentos reconocidos y marca los inválidos", () => {
    expect(h("/mode plan")).toBe("<ok>/mode</ok> <accent>plan</accent>");
    expect(h("/mode nope")).toBe("<ok>/mode</ok> <warn>nope</warn>");
    expect(h("/mode pl")).toBe("<ok>/mode</ok> pl"); // a medio escribir: no es un error
    expect(h("/models opus --all")).toBe("<ok>/models</ok> opus <accent>--all</accent>");
    expect(h("/models --x")).toBe("<ok>/models</ok> <warn>--x</warn>");
    expect(h("/exit ya")).toBe("<ok>/exit</ok> <warn>ya</warn>");
  });
});
