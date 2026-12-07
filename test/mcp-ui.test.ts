import { describe, expect, it } from "vitest";
import type { McpServerState } from "../src/mcp/manager.js";
import type { CanonicalRequest } from "../src/providers/canonical.js";
import { analyzeContext } from "../src/ui/context.js";
import { formatMcp, mcpStatusOf } from "../src/ui/mcp.js";

const ok: McpServerState = {
  name: "gh",
  source: "project",
  status: "connected",
  config: { type: "stdio", command: "npx", args: ["-y", "gh-mcp"], env: { TOKEN: "secreto" } },
  serverInfo: { name: "github", version: "2.0.0" },
  prompts: [],
  sandbox: "bwrap",
  tools: [
    { server: "gh", name: "get_issue", description: "Lee un issue\nmás detalle", inputSchema: { type: "object" } },
    { server: "gh", name: "create.issue", inputSchema: { type: "object" } },
  ],
};
const bad: McpServerState = {
  name: "db",
  source: "user",
  status: "failed",
  error: "no response after 10s",
  config: { type: "http", url: "https://db/mcp", headers: { Authorization: "Bearer secreto" } },
  tools: [],
  prompts: [],
  sandbox: "none",
};

describe("/mcp", () => {
  it("sin servidores", () => {
    expect(formatMcp([])).toMatch(/No hay servidores MCP configurados/);
  });

  it("listado con estado, transporte, origen, sandbox (en stdio), tools y error", () => {
    expect(formatMcp([ok, bad])).toBe(
      [
        "",
        "  ✓ gh  conectado  stdio · proyecto · sandbox bwrap  2 tools",
        "  ✗ db  falló  http · usuario",
        "    no response after 10s",
        "",
        "  1 de 2 conectados · /mcp <servidor> para ver sus tools",
        "",
      ].join("\n"),
    );
  });

  it("detalle de un servidor: comando y tools con su nombre para el modelo", () => {
    const s = formatMcp([ok, bad], { server: "gh" });
    expect(s).toContain("npx -y gh-mcp");
    expect(s).toContain("mcp__gh__get_issue     Lee un issue\n");
    expect(s).toContain("mcp__gh__create_issue");
    expect(s).not.toContain("secreto");
    expect(formatMcp([ok], { server: "zz" })).toMatch(/No hay ningún servidor MCP "zz"/);
  });

  it("mcp_status no lleva cabeceras ni env", () => {
    expect(JSON.stringify([ok, bad].map(mcpStatusOf))).not.toContain("secreto");
    expect(mcpStatusOf(bad)).toEqual({ name: "db", status: "failed", source: "user", transport: "http", tools: 0, error: "no response after 10s" });
  });
});

describe("/context con tools MCP", () => {
  it("agrupa las definiciones por servidor", () => {
    const tool = (name: string) => ({ name, description: "x".repeat(400), inputSchema: { type: "object" } });
    const req = { system: [], messages: [], tools: [tool("Read"), tool("mcp__gh__a"), tool("mcp__gh__b"), tool("mcp__db__q")] } as unknown as CanonicalRequest;
    const labels = analyzeContext(req).tools.map((t) => t.label);
    expect(labels[0]).toBe("MCP gh (2 tools)");
    expect(labels.slice(1).sort()).toEqual(["MCP db (1 tool)", "Read"]);
  });
});
