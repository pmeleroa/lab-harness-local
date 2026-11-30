import { mkdtempSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { loadEnvFile } from "../src/env.js";

const ws = () => mkdtempSync(path.join(os.tmpdir(), "harness-env-"));

describe("loadEnvFile", () => {
  it("lee el .env del workspace sin pisar lo que ya trae el entorno", () => {
    const dir = ws();
    writeFileSync(path.join(dir, ".env"), "# comentario\nHARNESS_MODEL=m-del-fichero\nANTHROPIC_API_KEY=\"de-fichero\"\n");
    const env: NodeJS.ProcessEnv = { ANTHROPIC_API_KEY: "del-entorno" };
    const r = loadEnvFile(dir, undefined, env);
    expect(env).toEqual({ ANTHROPIC_API_KEY: "del-entorno", HARNESS_MODEL: "m-del-fichero" });
    expect(r).toEqual({ file: path.join(dir, ".env"), loaded: ["HARNESS_MODEL"], skipped: ["ANTHROPIC_API_KEY"] });
  });

  it("sin .env en el workspace no hace nada", () => {
    const env: NodeJS.ProcessEnv = {};
    expect(loadEnvFile(ws(), undefined, env).file).toBeNull();
    expect(env).toEqual({});
  });

  it("--env: relativo al workspace, y tiene que existir", () => {
    const dir = ws();
    writeFileSync(path.join(dir, "otro.env"), "ANTHROPIC_BASE_URL=http://localhost:4000\n");
    const env: NodeJS.ProcessEnv = {};
    loadEnvFile(dir, "otro.env", env);
    expect(env.ANTHROPIC_BASE_URL).toBe("http://localhost:4000");
    expect(() => loadEnvFile(dir, "no-existe.env", {})).toThrow(/No se puede leer/);
  });
});
