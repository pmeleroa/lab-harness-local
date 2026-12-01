import { describe, expect, it } from "vitest";
import { fromAnthropicContent, toAnthropicParams } from "../src/providers/anthropic.js";
import type { CanonicalRequest } from "../src/providers/canonical.js";

const req: CanonicalRequest = {
  model: "claude-sonnet-5-5",
  maxTokens: 1000,
  system: [{ text: "base" }, { text: "env + memoria", cache: true }],
  tools: [
    { name: "Read", description: "r", inputSchema: { type: "object" } },
    { name: "Bash", description: "b", inputSchema: { type: "object" } },
  ],
  messages: [
    { role: "user", content: [{ type: "text", text: "hola" }] },
    {
      role: "assistant",
      content: [
        { type: "thinking", thinking: "pienso", signature: "sig==" },
        { type: "tool_use", id: "t1", name: "Read", input: { file_path: "a" } },
      ],
    },
    { role: "user", content: [{ type: "tool_result", tool_use_id: "t1", content: "x", is_error: true }] },
  ],
  thinking: { type: "adaptive" },
};

describe("Anthropic adapter", () => {
  const p = toAnthropicParams(req) as unknown as Record<string, any>;

  it("coloca breakpoints de caché: última tool, último system cacheable, último bloque", () => {
    expect(p.tools[0].cache_control).toBeUndefined();
    expect(p.tools[1].cache_control).toEqual({ type: "ephemeral" });
    expect(p.system[0].cache_control).toBeUndefined();
    expect(p.system[1].cache_control).toEqual({ type: "ephemeral" });
    expect(p.messages[2].content[0].cache_control).toEqual({ type: "ephemeral" });
    expect(p.messages[0].content[0].cache_control).toBeUndefined();

    const breakpoints = JSON.stringify(p).match(/"cache_control"/g)?.length;
    expect(breakpoints).toBeLessThanOrEqual(4);
  });

  it("reenvía thinking intacto, con firma y sin cache_control", () => {
    expect(p.messages[1].content[0]).toEqual({ type: "thinking", thinking: "pienso", signature: "sig==" });
  });

  it("mapea is_error y thinking adaptive", () => {
    expect(p.messages[2].content[0].is_error).toBe(true);
    expect(p.thinking).toEqual({ type: "adaptive" });
  });

  it("sin caché no añade ningún breakpoint", () => {
    expect(JSON.stringify(toAnthropicParams(req, false))).not.toContain("cache_control");
  });

  it("descarta bloques desconocidos de la respuesta", () => {
    const blocks = fromAnthropicContent([
      { type: "text", text: "hi", citations: null },
      { type: "server_tool_use", id: "s", name: "web_search", input: {} },
    ] as never);
    expect(blocks).toEqual([{ type: "text", text: "hi" }]);
  });
});
