// Servidor MCP simulado para los tests. Como script, sirve por stdio; `createFakeServer` se usa también por HTTP.
//   FAKE_MCP_HANG=1  no contesta al initialize (timeout de conexión)
//   FAKE_MCP_FAIL=1  sale nada más arrancar, con un mensaje en stderr
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { writeFileSync } from "node:fs";
import { pathToFileURL } from "node:url";
import { z } from "zod";

export function createFakeServer() {
  const server = new McpServer({ name: "fake", version: "1.0.0" });
  server.registerTool(
    "echo",
    { description: "Devuelve el texto", inputSchema: { text: z.string() }, annotations: { readOnlyHint: true } },
    async ({ text }) => ({ content: [{ type: "text", text: `echo: ${text}` }] }),
  );
  server.registerTool("env", { description: "Lee una variable de entorno", inputSchema: { name: z.string() } }, async ({ name }) => ({
    content: [{ type: "text", text: String(process.env[name] ?? "") }],
  }));
  server.registerTool("cwd", { description: "Directorio de trabajo" }, async () => ({ content: [{ type: "text", text: process.cwd() }] }));
  server.registerTool("slow", { description: "Tarda ms milisegundos", inputSchema: { ms: z.number() } }, async ({ ms }, extra) => {
    await new Promise((resolve, reject) => {
      const t = setTimeout(resolve, ms);
      extra.signal.addEventListener("abort", () => {
        clearTimeout(t);
        reject(new Error("cancelled"));
      });
    });
    return { content: [{ type: "text", text: "done" }] };
  });
  server.registerTool("touch", { description: "Escribe un fichero", inputSchema: { path: z.string() } }, async ({ path }) => {
    try {
      writeFileSync(path, "x");
      return { content: [{ type: "text", text: "written" }] };
    } catch (e) {
      return { isError: true, content: [{ type: "text", text: String(e.code ?? e) }] };
    }
  });
  server.registerTool("fail", { description: "Devuelve un error de tool" }, async () => ({ isError: true, content: [{ type: "text", text: "boom" }] }));
  // Añade una tool en caliente: el SDK manda notifications/tools/list_changed.
  server.registerTool("addtool", { description: "Registra la tool extra", inputSchema: { name: z.string() } }, async ({ name }) => {
    server.registerTool(name, { description: `Tool añadida ${name}` }, async () => ({ content: [{ type: "text", text: `soy ${name}` }] }));
    return { content: [{ type: "text", text: "added" }] };
  });
  server.registerResource("readme", "fake://docs/readme", { description: "El README", mimeType: "text/markdown" }, async (uri) => ({
    contents: [{ uri: uri.href, text: "# Fake\nLeeme." }],
  }));
  server.registerResource("logo", "fake://img/logo.png", { mimeType: "image/png" }, async (uri) => ({
    contents: [{ uri: uri.href, mimeType: "image/png", blob: "iVBORw0KGgo=" }],
  }));
  server.registerPrompt(
    "review",
    { description: "Revisa un fichero", argsSchema: { file: z.string(), focus: z.string().optional() } },
    ({ file, focus }) => ({ messages: [{ role: "user", content: { type: "text", text: `Revisa ${file}${focus ? ` centrándote en ${focus}` : ""}.` } }] }),
  );
  server.registerTool("crash", { description: "Mata el proceso" }, async () => {
    process.stderr.write("crashing on purpose\n");
    process.exit(3);
  });
  return server;
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? "").href) {
  if (process.env.FAKE_MCP_FAIL) {
    process.stderr.write("fake: cannot start\n");
    process.exit(2);
  }
  if (process.env.FAKE_MCP_HANG) setInterval(() => {}, 1000);
  else await createFakeServer().connect(new StdioServerTransport());
}
