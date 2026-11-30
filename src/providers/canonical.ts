/**
 * Formato canónico del harness.
 *
 * Es deliberadamente el modelo de content blocks de Anthropic: es el más expresivo
 * (thinking firmado, tool_use/tool_result emparejados por id). El resto de
 * proveedores se adaptan a esto en el borde, nunca al revés.
 */

export type TextBlock = { type: "text"; text: string };

/** Debe devolverse intacto (con firma) en el turno siguiente. */
export type ThinkingBlock =
  | { type: "thinking"; thinking: string; signature: string }
  | { type: "redacted_thinking"; data: string };

export type ToolUseBlock = { type: "tool_use"; id: string; name: string; input: unknown };

export type ToolResultBlock = {
  type: "tool_result";
  tool_use_id: string;
  content: string;
  is_error?: boolean;
};

export type ImageBlock = {
  type: "image";
  mediaType: "image/png" | "image/jpeg" | "image/gif" | "image/webp";
  data: string; // base64
};

export type Block = TextBlock | ThinkingBlock | ToolUseBlock | ToolResultBlock | ImageBlock;

export interface Message {
  role: "user" | "assistant";
  content: Block[];
}

export interface ToolSpec {
  name: string;
  description: string;
  inputSchema: Record<string, unknown>; // JSON Schema
}

/** Partes del system prompt. `cache: true` marca el final de un prefijo estable. */
export interface SystemPart {
  text: string;
  cache?: boolean;
}

export interface CanonicalRequest {
  model: string;
  system: SystemPart[];
  tools: ToolSpec[];
  messages: Message[];
  maxTokens: number;
  thinking?: { type: "adaptive" } | { type: "budget"; budgetTokens: number };
}

export type StopReason =
  | "end_turn"
  | "tool_use"
  | "max_tokens"
  | "stop_sequence"
  | "pause_turn"
  | "refusal"
  | "other";

export interface Usage {
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens: number;
  cacheWriteTokens: number;
}

export const emptyUsage = (): Usage => ({
  inputTokens: 0,
  outputTokens: 0,
  cacheReadTokens: 0,
  cacheWriteTokens: 0,
});

export const addUsage = (a: Usage, b: Usage): Usage => ({
  inputTokens: a.inputTokens + b.inputTokens,
  outputTokens: a.outputTokens + b.outputTokens,
  cacheReadTokens: a.cacheReadTokens + b.cacheReadTokens,
  cacheWriteTokens: a.cacheWriteTokens + b.cacheWriteTokens,
});

export type ProviderEvent =
  | { t: "text_delta"; text: string }
  | { t: "thinking_delta"; text: string }
  | { t: "tool_use_start"; id: string; name: string }
  | { t: "message_end"; message: Message; stopReason: StopReason; usage: Usage };

export interface ProviderCapabilities {
  cache: boolean;
  thinking: boolean;
  parallelTools: boolean;
  contextWindow: number;
}

/** Entrada del catálogo de modelos. Solo `id` está garantizado: los gateways rellenan poco. */
export interface ModelInfo {
  id: string;
  displayName?: string;
  createdAt?: string;
  contextWindow?: number;
  maxOutputTokens?: number;
  lifecycle?: "active" | "deprecated" | "retired";
  /** Quién sirve el modelo, si el endpoint lo dice (`owned_by` en LiteLLM). */
  ownedBy?: string;
}

export interface Provider {
  readonly id: string;
  readonly capabilities: ProviderCapabilities;
  /** Debe terminar siempre con exactamente un `message_end` o lanzar. */
  stream(req: CanonicalRequest, signal: AbortSignal): AsyncIterable<ProviderEvent>;
  countTokens?(req: CanonicalRequest): Promise<number>;
  listModels?(signal?: AbortSignal): Promise<ModelInfo[]>;
}

export const toolUses = (m: Message): ToolUseBlock[] =>
  m.content.filter((b): b is ToolUseBlock => b.type === "tool_use");

export const textOf = (m: Message): string =>
  m.content
    .filter((b): b is TextBlock => b.type === "text")
    .map((b) => b.text)
    .join("");
