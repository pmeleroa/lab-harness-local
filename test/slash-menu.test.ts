import { describe, expect, it } from "vitest";
import { type SlashCommand, matchCommands, menuLines, suggest } from "../src/ui/slash-menu.js";

const cmds: SlashCommand[] = [
  { name: "/mode", args: "<m>", description: "cambia el modo", values: { plan: "solo lectura", bypass: "todo" } },
  { name: "/models", args: "[filtro] [--all]", description: "lista los modelos", values: { "--all": "con retirados" } },
  { name: "/exit", description: "sale" },
];
const names = (l: string) => matchCommands(l, cmds).map((c) => c.name);
const labels = (l: string) => suggest(l, cmds)?.items.map((i) => i.label);

describe("matchCommands", () => {
  it("con solo la barra lista todos", () => {
    expect(names("/")).toEqual(["/mode", "/models", "/exit"]);
  });

  it("filtra según se escribe, prefijo antes que subcadena", () => {
    expect(names("/mo")).toEqual(["/mode", "/models"]);
    expect(names("/model")).toEqual(["/models"]);
    expect(names("/x")).toEqual(["/exit"]);
    expect(names("/E")).toEqual(["/exit", "/mode", "/models"]);
  });

  it("no casa fuera de un slash command ni con argumentos", () => {
    expect(names("hola")).toEqual([]);
    expect(names("/models ")).toEqual([]);
    expect(names("/zz")).toEqual([]);
  });
});

describe("suggest", () => {
  it("escribiendo el comando propone comandos con su firma", () => {
    expect(labels("/mo")).toEqual(["/mode <m>", "/models [filtro] [--all]"]);
    expect(suggest("/mo", cmds)?.hint).toBeUndefined();
    expect(suggest("/zz", cmds)).toBeNull();
    expect(suggest("hola", cmds)).toBeNull();
  });

  it("con el comando reconocido mantiene la firma y propone sus valores filtrados", () => {
    const s = suggest("/mode ", cmds)!;
    expect(s.hint).toBe("/mode <m>  cambia el modo");
    expect(s.items.map((i) => [i.label, i.detail])).toEqual([
      ["plan", "solo lectura"],
      ["bypass", "todo"],
    ]);
    expect(labels("/mode pl")).toEqual(["plan"]);
    expect(suggest("/mode pl", cmds)!.items[0]!.line).toBe("/mode plan");
  });

  it("sin valores que casen sigue mostrando la firma", () => {
    expect(suggest("/mode xx", cmds)).toMatchObject({ hint: "/mode <m>  cambia el modo", items: [] });
    expect(suggest("/exit ", cmds)).toMatchObject({ hint: "/exit  sale", items: [] });
  });

  it("no repite lo ya dado ni propone un segundo posicional", () => {
    expect(labels("/mode plan ")).toEqual([]);
    expect(labels("/models opus ")).toEqual(["--all"]);
    expect(labels("/models --all ")).toEqual([]);
    expect(suggest("/models opus --a", cmds)!.items[0]!.line).toBe("/models opus --all");
  });

  it("un comando desconocido con argumentos no abre menú", () => {
    expect(suggest("/zz a", cmds)).toBeNull();
  });
});

describe("menuLines", () => {
  const style = { selected: (s: string) => `[${s}]`, dim: (s: string) => s, hint: (s: string) => `<${s}>` };

  it("alinea las sugerencias, marca la selección y recorta al ancho", () => {
    const lines = menuLines(suggest("/", cmds)!, 1, 80, style);
    expect(lines).toEqual([
      "  /mode <m>                 cambia el modo",
      "[  /models [filtro] [--all]  lista los modelos]",
      "  /exit                     sale",
    ]);
    expect(menuLines(suggest("/", cmds)!, 0, 12, style)[0]).toBe("[  /mode <m>…]");
  });

  it("en argumentos pone la firma arriba y los valores sangrados debajo", () => {
    expect(menuLines(suggest("/mode ", cmds)!, 0, 80, style)).toEqual([
      "<  /mode <m>  cambia el modo>",
      "[    plan    solo lectura]",
      "    bypass  todo",
    ]);
    expect(menuLines(suggest("/exit ", cmds)!, 0, 80, style)).toEqual(["<  /exit  sale>"]);
  });

  it("pagina y sigue a la selección cuando hay muchos", () => {
    const many = Array.from({ length: 12 }, (_, i) => ({ name: `/c${i}`, description: "x" }));
    const st = suggest("/", many)!;
    expect(menuLines(st, 0, 80, style).at(-1)).toBe("  … 4 más");
    const end = menuLines(st, 11, 80, style);
    expect(end).toHaveLength(8);
    expect(end.at(-1)).toBe("[  /c11  x]");
  });
});
