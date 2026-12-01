import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import { createServer, type Server } from "node:http";
import { existsSync, mkdtempSync, realpathSync } from "node:fs";
import { seatbeltSandbox } from "../src/policy/sandbox/index.js";
import type { AddressInfo } from "node:net";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import type { McpServerEntry } from "../src/mcp/config.js";
import { McpManager } from "../src/mcp/manager.js";
// @ts-expect-error: fixture en JS, sin tipos
import { createFakeServer } from "./fixtures/mcp-server.mjs";

const FIXTURE = fileURLToPath(new URL("./fixtures/mcp-server.mjs", import.meta.url));
const ws = realpathSync(mkdtempSync(path.join(os.tmpdir(), "harness-mcp-")));

const stdio = (name: string, env: Record<string, string> = {}): McpServerEntry => ({
  name,
  source: "project",
  file: "x",
  config: { type: "stdio", command: process.execPath, args: [FIXTURE], env },
});

const managers: McpManager[] = [];
const servers: Server[] = [];
const manager = (entries: McpServerEntry[], o: { connectTimeoutMs?: number; callTimeoutMs?: number } = {}) => {
  const m = new McpManager(entries, { workspace: ws, ...o });
  managers.push(m);
  return m;
};
afterEach(async () => {
  await Promise.all(managers.splice(0).map((m) => m.dispose()));
  for (const s of servers.splice(0)) s.close();
});

/** Servidor HTTP sin sesión: un McpServer y un transporte por petición. Exige la cabecera X-Token. */
async function httpServer(port = 0): Promise<string> {
  const srv = createServer(async (req, res) => {
    if (req.headers["x-token"] !== "secreto") {
      res.writeHead(401).end("unauthorized");
      return;
    }
    const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined });
    const mcp = createFakeServer();
    res.on("close", () => {
      void transport.close();
      void mcp.close();
    });
    await mcp.connect(transport);
    await transport.handleRequest(req, res);
  });
  servers.push(srv);
  await new Promise<void>((r) => srv.listen(port, "127.0.0.1", r));
  return `http://127.0.0.1:${(srv.address() as AddressInfo).port}/mcp`;
}

const text = (r: { content: unknown }) => (r.content as { text?: string }[]).map((c) => c.text).join("");

describe("McpManager", () => {
  it("stdio: conecta, lista y llama; cwd en el workspace y env añadido al mínimo", async () => {
    const m = manager([stdio("fake", { FOO: "bar" })]);
    await m.connectAll();
    const [s] = m.servers();
    expect(s).toMatchObject({ name: "fake", status: "connected", serverInfo: { name: "fake", version: "1.0.0" } });
    expect(m.tools().map((t) => t.name)).toEqual(["echo", "env", "cwd", "slow", "touch", "fail", "addtool", "crash"]);
    expect(m.tools()[0]).toMatchObject({ server: "fake", description: "Devuelve el texto", annotations: { readOnlyHint: true } });
    expect(text(await m.callTool("fake", "echo", { text: "hola" }))).toBe("echo: hola");
    expect(text(await m.callTool("fake", "env", { name: "FOO" }))).toBe("bar");
    expect(text(await m.callTool("fake", "env", { name: "PATH" }))).not.toBe("");
    expect(realpathSync(text(await m.callTool("fake", "cwd", {})))).toBe(ws);
  });

  it("isError del servidor llega tal cual", async () => {
    const m = manager([stdio("fake")]);
    await m.connectAll();
    expect(await m.callTool("fake", "fail", {})).toMatchObject({ isError: true, content: [{ type: "text", text: "boom" }] });
  });

  it("http con cabeceras", async () => {
    const url = await httpServer();
    const m = manager([
      { name: "web", source: "user", file: "x", config: { type: "http", url, headers: { "X-Token": "secreto" } } },
      { name: "noauth", source: "user", file: "x", config: { type: "http", url, headers: {} } },
    ]);
    await m.connectAll();
    expect(m.servers().map((s) => [s.name, s.status])).toEqual([["web", "connected"], ["noauth", "failed"]]);
    expect(text(await m.callTool("web", "echo", { text: "x" }))).toBe("echo: x");
  });

  it("los fallos no bloquean a los demás: comando inexistente, salida con stderr, timeout", async () => {
    const m = manager(
      [
        stdio("ok"),
        { name: "nope", source: "project", file: "x", config: { type: "stdio", command: "/no/existe/mcp", args: [], env: {} } },
        stdio("dies", { FAKE_MCP_FAIL: "1" }),
        stdio("hangs", { FAKE_MCP_HANG: "1" }),
      ],
      { connectTimeoutMs: 1000 },
    );
    const t0 = Date.now();
    await m.connectAll();
    expect(Date.now() - t0).toBeLessThan(3000);
    const by = Object.fromEntries(m.servers().map((s) => [s.name, s]));
    expect(by.ok?.status).toBe("connected");
    expect(by.nope).toMatchObject({ status: "failed", error: expect.stringMatching(/ENOENT|not found|closed/i) });
    expect(by.dies).toMatchObject({ status: "failed", error: expect.stringContaining("fake: cannot start") });
    expect(by.hangs).toMatchObject({ status: "failed", error: "no response after 1s" });
    expect(m.tools().every((t) => t.server === "ok")).toBe(true);
    await expect(m.callTool("hangs", "echo", { text: "x" })).rejects.toThrow(/not connected: no response/);
  });

  it("un servidor que muere a mitad queda failed y las llamadas siguientes dan error claro", async () => {
    const m = manager([stdio("fake")]);
    await m.connectAll();
    await expect(m.callTool("fake", "crash", {})).rejects.toThrow();
    await new Promise((r) => setTimeout(r, 100));
    expect(m.servers()[0]).toMatchObject({ status: "failed", error: expect.stringContaining("crashing on purpose") });
    expect(m.tools()).toEqual([]);
    await expect(m.callTool("fake", "echo", { text: "x" })).rejects.toThrow(/not connected/);
  });

  it("abortar cancela la llamada en curso y el servidor sigue vivo", async () => {
    const m = manager([stdio("fake")]);
    await m.connectAll();
    const ac = new AbortController();
    const p = m.callTool("fake", "slow", { ms: 10_000 }, ac.signal);
    setTimeout(() => ac.abort(), 100);
    const t0 = Date.now();
    await expect(p).rejects.toThrow();
    expect(Date.now() - t0).toBeLessThan(2000);
    expect(text(await m.callTool("fake", "echo", { text: "sigo" }))).toBe("echo: sigo");
  });

  it("timeout de llamada", async () => {
    const m = manager([stdio("fake")], { callTimeoutMs: 200 });
    await m.connectAll();
    await expect(m.callTool("fake", "slow", { ms: 5000 })).rejects.toThrow(/timed out/i);
  });

  it("dispose termina los procesos stdio", async () => {
    const m = manager([stdio("fake")]);
    await m.connectAll();
    await m.dispose();
    expect(m.servers()[0]?.status).toBe("connected");
    await expect(m.callTool("fake", "echo", { text: "x" })).rejects.toThrow(/not connected/);
  });
});

const until = async (cond: () => boolean, ms = 3000) => {
  const t0 = Date.now();
  while (!cond()) {
    if (Date.now() - t0 > ms) throw new Error("timeout waiting");
    await new Promise((r) => setTimeout(r, 20));
  }
};

describe("McpManager: cambios y reconexión", () => {
  it("list_changed: relee las tools y avisa", async () => {
    const m = manager([stdio("fake")]);
    await m.connectAll();
    const seen: string[] = [];
    m.onToolsChanged((s) => seen.push(s));
    await m.callTool("fake", "addtool", { name: "extra" });
    await until(() => m.tools().some((t) => t.name === "extra"));
    expect(seen).toContain("fake");
    expect(text(await m.callTool("fake", "extra", {}))).toBe("soy extra");
  });

  it("caída avisa; reconnect vuelve a conectar un stdio", async () => {
    const m = manager([stdio("fake")]);
    await m.connectAll();
    const seen: string[] = [];
    m.onToolsChanged((s) => seen.push(s));
    await expect(m.callTool("fake", "crash", {})).rejects.toThrow();
    await until(() => m.servers()[0]?.status === "failed");
    expect(seen).toEqual(["fake"]);
    // Un stdio caído no se reintenta solo.
    await expect(m.callTool("fake", "echo", { text: "x" })).rejects.toThrow(/not connected/);
    const s = await m.reconnect("fake");
    expect(s.status).toBe("connected");
    expect(s.error).toBeUndefined();
    expect(text(await m.callTool("fake", "echo", { text: "otra vez" }))).toBe("echo: otra vez");
    await expect(m.reconnect("nope")).rejects.toThrow(/No MCP server/);
  });

  it("http caído al arrancar: la primera llamada reintenta la conexión", async () => {
    // Un puerto libre: se abre y se cierra un servidor para quedárselo.
    const probe = createServer();
    await new Promise<void>((r) => probe.listen(0, "127.0.0.1", r));
    const port = (probe.address() as AddressInfo).port;
    await new Promise((r) => probe.close(r));
    const url = `http://127.0.0.1:${port}/mcp`;
    const m = manager([{ name: "web", source: "user", file: "x", config: { type: "http", url, headers: { "X-Token": "secreto" } } }], { connectTimeoutMs: 1000 });
    await m.connectAll();
    expect(m.servers()[0]?.status).toBe("failed");
    await httpServer(port);
    expect(text(await m.callTool("web", "echo", { text: "vuelvo" }))).toBe("echo: vuelvo");
    expect(m.servers()[0]?.status).toBe("connected");
  });
});

// El sandbox de los servidores stdio (siempre dentro en el lab) lo cubre test/mcp.test.ts.
