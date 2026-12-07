import { describe, expect, it } from "vitest";
import { fromAnthropicModel } from "../src/providers/anthropic.js";
import type { ModelInfo } from "../src/providers/canonical.js";
import { formatModels, selectModels } from "../src/ui/models.js";

const catalog: ModelInfo[] = [
  fromAnthropicModel({
    id: "claude-opus-5-5",
    display_name: "Claude Opus 5.5",
    created_at: "2026-06-01T00:00:00Z",
    max_input_tokens: 1_000_000,
    max_tokens: 128_000,
    lifecycle: "active",
  }),
  fromAnthropicModel({
    id: "claude-sonnet-5-5",
    display_name: "Claude Sonnet 5.5",
    created_at: "2026-06-01T00:00:00Z",
    max_input_tokens: 1_000_000,
    max_tokens: 64_000,
    lifecycle: "active",
  }),
  fromAnthropicModel({ id: "claude-sonnet-4-5", display_name: "Claude Sonnet 4.5", lifecycle: "deprecated" }),
  fromAnthropicModel({ id: "claude-2-1", display_name: "Claude 2.1", lifecycle: "retired" }),
];

describe("fromAnthropicModel", () => {
  it("mapea la respuesta de la Models API", () => {
    expect(catalog[0]).toEqual({
      id: "claude-opus-5-5",
      displayName: "Claude Opus 5.5",
      createdAt: "2026-06-01T00:00:00Z",
      contextWindow: 1_000_000,
      maxOutputTokens: 128_000,
      lifecycle: "active",
    });
  });

  it("tolera el formato OpenAI de los gateways", () => {
    expect(fromAnthropicModel({ id: "llama", object: "model", created: 0, owned_by: "ollama" })).toEqual({
      id: "llama",
      ownedBy: "ollama",
    });
  });
});

describe("formatModels", () => {
  it("marca el modelo en uso y oculta los retirados", () => {
    const out = formatModels(catalog, { current: "claude-sonnet-5-5" });
    expect(out).toMatch(/^● claude-sonnet-5-5\s+Claude Sonnet 5\.5\s+1M\s+64k/m);
    expect(out).toMatch(/claude-sonnet-4-5.*deprecated/);
    expect(out).not.toContain("claude-2-1");
    expect(out).toContain("3 modelos · 1 retirados ocultos (--all)");
    expect(out).not.toContain("PROVEEDOR"); // columna vacía => omitida
  });

  it("filtra por subcadena e incluye retirados con all", () => {
    expect(selectModels(catalog, { filter: "OPUS" }).map((m) => m.id)).toEqual(["claude-opus-5-5"]);
    expect(selectModels(catalog, { all: true })).toHaveLength(4);
    expect(formatModels(catalog, { filter: "gpt" })).toBe('Ningún modelo coincide con "gpt".\n');
  });

  it("avisa si el modelo en uso no está en el catálogo", () => {
    expect(formatModels(catalog, { current: "mi-alias" })).toContain("(mi-alias) no aparece en el catálogo");
  });
});
