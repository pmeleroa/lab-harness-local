import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { expandVars, loadMcpConfig } from "../src/mcp/config.js";

const tmp = (p: string) => mkdtempSync(path.join(os.tmpdir(), p));
const write = (file: string, data: unknown) => {
  mkdirSync(path.dirname(file), { recursive: true });
  writeFileSync(file, typeof data === "string" ? data : JSON.stringify(data));
};

let home: string;
let ws: string;
beforeEach(() => {
  home = tmp("harness-mcp-home-");
  ws = tmp("harness-mcp-ws-");
  vi.spyOn(os, "homedir").mockReturnValue(home);
});
afterEach(() => vi.restoreAllMocks());

const userFile = () => path.join(home, ".harness", "settings.json");
const localFile = () => path.join(ws, ".harness", "settings.local.json");
const projectFile = () => path.join(ws, ".mcp.json");

describe("loadMcpConfig", () => {
  it("sin ficheros no hay servidores", () => {
    expect(loadMcpConfig(ws, { env: {} })).toEqual({ servers: [], warnings: [] });
  });

  it("stdio y http, con valores por defecto y origen", () => {
    write(projectFile(), { mcpServers: { git: { command: "uvx", args: ["mcp-server-git"] }, docs: { type: "http", url: "https://mcp.example.com/mcp" } } });
    const { servers, warnings } = loadMcpConfig(ws, { env: {} });
    expect(warnings).toEqual([]);
    expect(servers).toEqual([
      { name: "git", source: "project", file: projectFile(), config: { type: "stdio", command: "uvx", args: ["mcp-server-git"], env: {} } },
      { name: "docs", source: "project", file: projectFile(), config: { type: "http", url: "https://mcp.example.com/mcp", headers: {}, oauth: {} } },
    ]);
  });

  it("precedencia: usuario < .mcp.json < local < --mcp-config; el servidor se sustituye entero", () => {
    write(userFile(), { model: "x", mcpServers: { a: { command: "user-a" }, b: { command: "user-b" }, u: { command: "only-user" } } });
    write(projectFile(), { mcpServers: { a: { command: "project-a", args: ["--x"] }, b: { command: "project-b" } } });
    write(localFile(), { mcpServers: { b: { url: "http://localhost:9000/mcp" } } });
    write(path.join(ws, "extra.json"), { mcpServers: { c: { command: "flag-c" } } });
    const { servers } = loadMcpConfig(ws, { env: {}, files: ["extra.json"] });
    const by = Object.fromEntries(servers.map((s) => [s.name, s]));
    expect(by.u?.source).toBe("user");
    expect(by.a).toMatchObject({ source: "project", config: { command: "project-a", args: ["--x"] } });
    expect(by.b).toMatchObject({ source: "local", config: { type: "http", url: "http://localhost:9000/mcp" } });
    expect(by.c?.source).toBe("flag");
  });

  it("--strict-mcp-config: solo los de --mcp-config", () => {
    write(projectFile(), { mcpServers: { a: { command: "a" } } });
    write(path.join(ws, "only.json"), { mcpServers: { b: { command: "b" } } });
    expect(loadMcpConfig(ws, { env: {}, files: ["only.json"], strict: true }).servers.map((s) => s.name)).toEqual(["b"]);
  });

  it("--mcp-config tiene que existir y ser JSON válido", () => {
    expect(() => loadMcpConfig(ws, { env: {}, files: ["no-existe.json"] })).toThrow(/No se puede leer/);
    write(path.join(ws, "roto.json"), "{");
    expect(() => loadMcpConfig(ws, { env: {}, files: ["roto.json"] })).toThrow(/JSON inválido/);
  });

  it("expande ${VAR} y ${VAR:-defecto} en command, args, env, url y headers", () => {
    write(projectFile(), {
      mcpServers: {
        s: { command: "${BIN}", args: ["--token=${TOKEN}"], env: { LEVEL: "${LEVEL:-info}" } },
        h: { url: "${BASE:-http://localhost:1}/mcp", headers: { Authorization: "Bearer ${TOKEN}" } },
      },
    });
    const { servers } = loadMcpConfig(ws, { env: { BIN: "/usr/bin/srv", TOKEN: "t0k" } });
    expect(servers[0]?.config).toEqual({ type: "stdio", command: "/usr/bin/srv", args: ["--token=t0k"], env: { LEVEL: "info" } });
    expect(servers[1]?.config).toEqual({ type: "http", url: "http://localhost:1/mcp", headers: { Authorization: "Bearer t0k" } });
  });

  it("un servidor con variables sin definir se ignora con aviso; el resto sigue", () => {
    write(projectFile(), { mcpServers: { gh: { url: "https://x/mcp", headers: { Authorization: "Bearer ${GH_TOKEN}" } }, ok: { command: "ok" } } });
    const { servers, warnings } = loadMcpConfig(ws, { env: {} });
    expect(servers.map((s) => s.name)).toEqual(["ok"]);
    expect(warnings).toEqual([expect.stringMatching(/"gh".*\$GH_TOKEN/)]);
  });

  it("entradas inválidas: aviso y se sigue con las demás", () => {
    write(projectFile(), {
      mcpServers: {
        "con espacio": { command: "x" },
        sse: { type: "sse", url: "http://x/sse" },
        nada: { args: ["sin command"] },
        url: { url: "no es una url" },
        bueno: { command: "ok" },
      },
    });
    const { servers, warnings } = loadMcpConfig(ws, { env: {} });
    expect(servers.map((s) => s.name)).toEqual(["bueno"]);
    expect(warnings).toHaveLength(4);
    expect(warnings.join("\n")).toMatch(/nombre solo admite/);
    expect(warnings.join("\n")).toMatch(/SSE no está soportado/);
    expect(warnings.join("\n")).toMatch(/command/);
    expect(warnings.join("\n")).toMatch(/URL inválida/);
  });

  it("un .mcp.json roto se ignora con aviso", () => {
    write(projectFile(), "{ roto");
    write(localFile(), { mcpServers: { ok: { command: "ok" } } });
    const { servers, warnings } = loadMcpConfig(ws, { env: {} });
    expect(servers.map((s) => s.name)).toEqual(["ok"]);
    expect(warnings).toEqual([expect.stringMatching(/JSON inválido/)]);
  });
});

describe("oauth por servidor http", () => {
  it("por defecto sí; con cabecera Authorization u oauth: false, no; con opciones, las expande", () => {
    write(projectFile(), {
      mcpServers: {
        a: { url: "https://a/mcp" },
        b: { url: "https://b/mcp", headers: { authorization: "Bearer x" } },
        c: { url: "https://c/mcp", oauth: false },
        d: { url: "https://d/mcp", oauth: { clientId: "cid", clientSecret: "${SECRET}", callbackPort: 4000 } },
      },
    });
    const by = Object.fromEntries(loadMcpConfig(ws, { env: { SECRET: "s3" } }).servers.map((s) => [s.name, s.config]));
    expect(by.a).toMatchObject({ oauth: {} });
    expect(by.b).not.toHaveProperty("oauth");
    expect(by.c).not.toHaveProperty("oauth");
    expect(by.d).toMatchObject({ oauth: { clientId: "cid", clientSecret: "s3", callbackPort: 4000 } });
  });
});

describe("sandbox por servidor", () => {
  // En el lab todo servidor stdio corre dentro del sandbox: la configuración solo puede quitarle la red.
  it("true no cambia nada; { network: \"none\" } le quita la red; false se ignora con aviso", () => {
    write(projectFile(), { mcpServers: { a: { command: "a", sandbox: true }, b: { command: "b", sandbox: { network: "none" } }, c: { command: "c", sandbox: false } } });
    const { servers, warnings } = loadMcpConfig(ws, { env: {} });
    const by = Object.fromEntries(servers.map((s) => [s.name, s.config]));
    expect(by.a).not.toHaveProperty("network");
    expect(by.b).toMatchObject({ network: "none" });
    expect(by.c).not.toHaveProperty("network");
    expect(warnings).toEqual([expect.stringMatching(/"sandbox": false: se ignora y corre dentro del sandbox/)]);
  });
});

describe("expandVars", () => {
  it("deja intacto lo que no es ${...} y trata vacío como no definido", () => {
    const missing = new Set<string>();
    expect(expandVars("$HOME $$ ${A} ${B:-def}", { A: "", B: "" }, missing)).toBe("$HOME $$  def");
    expect([...missing]).toEqual(["A"]);
  });
});
