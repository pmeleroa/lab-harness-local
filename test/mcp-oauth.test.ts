import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import { existsSync, readFileSync, statSync } from "node:fs";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import type { McpServerEntry } from "../src/mcp/config.js";
import { McpManager } from "../src/mcp/manager.js";
import { oauthDir } from "../src/mcp/oauth.js";
// @ts-expect-error: fixture en JS, sin tipos
import { createFakeServer } from "./fixtures/mcp-server.mjs";

const servers: Server[] = [];
const managers: McpManager[] = [];
afterEach(async () => {
  await Promise.all(managers.splice(0).map((m) => m.dispose()));
  for (const s of servers.splice(0)) s.close();
});

async function freePort(): Promise<number> {
  const s = createServer();
  await new Promise<void>((r) => s.listen(0, "127.0.0.1", r));
  const port = (s.address() as AddressInfo).port;
  await new Promise((r) => s.close(r));
  return port;
}

/**
 * Servidor MCP protegido con OAuth y su servidor de autorización, en el mismo origen: metadata (RFC 9728 y
 * 8414), registro dinámico, /authorize (aprueba sin preguntar y redirige con code y state) y /token.
 */
async function oauthServer() {
  const seen = { registered: 0, tokens: 0, verifier: "" };
  let base = "";
  const srv = createServer(async (req, res) => {
    const u = new URL(req.url ?? "/", base);
    const json = (code: number, body: unknown) => res.writeHead(code, { "content-type": "application/json" }).end(JSON.stringify(body));
    const body = async () => {
      let s = "";
      for await (const c of req) s += c;
      return s;
    };
    if (u.pathname.startsWith("/.well-known/oauth-protected-resource")) return json(200, { resource: `${base}/mcp`, authorization_servers: [base] });
    if (u.pathname.startsWith("/.well-known/oauth-authorization-server"))
      return json(200, {
        issuer: base,
        authorization_endpoint: `${base}/authorize`,
        token_endpoint: `${base}/token`,
        registration_endpoint: `${base}/register`,
        response_types_supported: ["code"],
        grant_types_supported: ["authorization_code", "refresh_token"],
        code_challenge_methods_supported: ["S256"],
        token_endpoint_auth_methods_supported: ["none"],
      });
    if (u.pathname === "/register" && req.method === "POST") {
      seen.registered++;
      return json(201, { ...JSON.parse(await body()), client_id: "cid-1", client_id_issued_at: 1 });
    }
    if (u.pathname === "/authorize") {
      const redirect = new URL(u.searchParams.get("redirect_uri")!);
      redirect.searchParams.set("code", "code-1");
      redirect.searchParams.set("state", u.searchParams.get("state") ?? "");
      return res.writeHead(302, { location: redirect.href }).end();
    }
    if (u.pathname === "/token" && req.method === "POST") {
      const p = new URLSearchParams(await body());
      if (p.get("code") !== "code-1" || !p.get("code_verifier")) return json(400, { error: "invalid_grant" });
      seen.tokens++;
      seen.verifier = p.get("code_verifier")!;
      return json(200, { access_token: "tok-1", token_type: "Bearer", expires_in: 3600 });
    }
    if (u.pathname === "/mcp") {
      if (req.headers.authorization !== "Bearer tok-1")
        return res.writeHead(401, { "www-authenticate": `Bearer resource_metadata="${base}/.well-known/oauth-protected-resource"` }).end();
      const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined });
      const mcp = createFakeServer();
      res.on("close", () => {
        void transport.close();
        void mcp.close();
      });
      await mcp.connect(transport);
      return transport.handleRequest(req, res);
    }
    res.writeHead(404).end();
  });
  servers.push(srv);
  await new Promise<void>((r) => srv.listen(0, "127.0.0.1", r));
  base = `http://127.0.0.1:${(srv.address() as AddressInfo).port}`;
  return { url: `${base}/mcp`, seen };
}

describe("OAuth MCP", () => {
  it("sin tokens queda pendiente de login; el login hace el flujo, guarda los tokens (600) y conecta", async () => {
    const { url, seen } = await oauthServer();
    const callbackPort = await freePort();
    const entry: McpServerEntry = { name: "secure", source: "user", file: "x", config: { type: "http", url, headers: {}, oauth: { callbackPort } } };
    const m = new McpManager([entry], { workspace: process.cwd() });
    managers.push(m);
    await m.connectAll();
    expect(m.servers()[0]).toMatchObject({ status: "failed", needsAuth: true, error: "needs authorization: /mcp login secure" });

    // El "navegador": sigue la URL de autorización y el redirect al callback local.
    const opened: string[] = [];
    const s = await m.login("secure", async (u) => {
      opened.push(u.href);
      await fetch(u);
    });
    expect(opened[0]).toMatch(/\/authorize\?.*code_challenge=/);
    expect(s).toMatchObject({ status: "connected" });
    expect(s.needsAuth).toBeUndefined();
    expect(seen).toMatchObject({ registered: 1, tokens: 1 });

    const file = path.join(oauthDir(), "secure.json");
    expect(statSync(file).mode & 0o777).toBe(0o600);
    expect(JSON.parse(readFileSync(file, "utf8"))).toMatchObject({ url, tokens: { access_token: "tok-1" }, clientInformation: { client_id: "cid-1" } });

    // Otra sesión: con los tokens guardados conecta directamente.
    const again = new McpManager([entry], { workspace: process.cwd() });
    managers.push(again);
    await again.connectAll();
    expect(again.servers()[0]?.status).toBe("connected");
    expect(seen.tokens).toBe(1);
  });

  it("un callback con state incorrecto no autoriza", async () => {
    const { url } = await oauthServer();
    const callbackPort = await freePort();
    const m = new McpManager([{ name: "secure2", source: "user", file: "x", config: { type: "http", url, headers: {}, oauth: { callbackPort } } }], { workspace: process.cwd() });
    managers.push(m);
    await m.connectAll();
    await expect(
      m.login("secure2", async () => {
        await fetch(`http://127.0.0.1:${callbackPort}/callback?code=code-1&state=otro`);
      }),
    ).rejects.toThrow(/state mismatch/);
    expect(existsSync(path.join(oauthDir(), "secure2.json")) && JSON.parse(readFileSync(path.join(oauthDir(), "secure2.json"), "utf8")).tokens).toBeFalsy();
  });

  it("login de un servidor sin OAuth es un error", async () => {
    const m = new McpManager([{ name: "plain", source: "user", file: "x", config: { type: "http", url: "http://127.0.0.1:1/mcp", headers: {} } }], { workspace: process.cwd(), connectTimeoutMs: 500 });
    managers.push(m);
    await expect(m.login("plain", () => {})).rejects.toThrow(/does not use OAuth/);
  });
});
