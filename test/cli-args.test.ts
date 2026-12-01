import { describe, expect, it } from "vitest";
import { CliError, parseCli } from "../src/cli-args.js";

describe("parseCli", () => {
  it("el prompt posicional de las partes 2 a 8 sigue valiendo, con sus opciones delante", () => {
    const { command, options } = parseCli(["--workspace", "examples/demo", "--context-window", "8192", "¿Dónde", "está", "el", "descuento?"]);
    expect(command).toEqual({ kind: "run", prompt: "¿Dónde está el descuento?" });
    expect(options).toMatchObject({ workspace: "examples/demo", contextWindow: 8192, outputFormat: "text" });
  });

  it("-p es lo mismo que el posicional; los dos a la vez, no", () => {
    expect(parseCli(["-p", "hola"]).command).toEqual({ kind: "run", prompt: "hola" });
    expect(parseCli(["--print", "hola", "--output-format", "stream-json"]).options.outputFormat).toBe("stream-json");
    expect(() => parseCli(["-p", "hola", "otra"])).toThrow(CliError);
    expect(() => parseCli(["-p", "  "])).toThrow(/-p necesita un prompt/);
  });

  it("sin prompt queda a null: la CLI lo lee de stdin o abre la interfaz", () => {
    expect(parseCli([]).command).toEqual({ kind: "run", prompt: null });
    expect(parseCli(["--no-tui", "-m", "qwen3:8b"]).options).toMatchObject({ noTui: true, model: "qwen3:8b" });
  });

  it("models y replay ganan como subcomandos aunque parezcan un prompt", () => {
    expect(parseCli(["models"]).command).toEqual({ kind: "models" });
    expect(parseCli(["models", "qwen", "--all"])).toMatchObject({ command: { kind: "models", filter: "qwen" }, options: { all: true } });
    expect(parseCli(["replay", "1a2b", "--until", "3"])).toMatchObject({ command: { kind: "replay", id: "1a2b" }, options: { until: 3 } });
    // Un prompt que solo empieza igual no es un subcomando.
    expect(parseCli(["models?"]).command).toEqual({ kind: "run", prompt: "models?" });
    expect(() => parseCli(["models", "-p", "x"])).toThrow(/no va con el subcomando models/);
  });

  it("los argumentos inválidos son CliError (la CLI sale con 2)", () => {
    for (const argv of [
      ["--max-turns", "0", "x"],
      ["--context-window", "mucho", "x"],
      ["--permission-mode", "yolo", "x"],
      ["--sandbox", "docker", "x"],
      ["--provider", "otro", "x"],
      ["--output-format", "xml", "x"],
      ["-c", "-r", "abc", "x"],
      ["--strict-mcp-config", "x"],
      ["--opcion-que-no-existe"],
    ])
      expect(() => parseCli(argv), argv.join(" ")).toThrow(CliError);
  });

  it("help y version, antes que nada", () => {
    expect(parseCli(["-h", "x"]).command).toEqual({ kind: "help" });
    expect(parseCli(["--version"]).command).toEqual({ kind: "version" });
  });
});
