import Anthropic from "@anthropic-ai/sdk";
import type {
  Block,
  CanonicalRequest,
  Message,
  ModelInfo,
  Provider,
  ProviderCapabilities,
  ProviderEvent,
  StopReason,
  Usage,
} from "./canonical.js";

type A = typeof Anthropic.prototype.messages;
type CreateParams = Parameters<A["stream"]>[0];
type MessageParam = Anthropic.Messages.MessageParam;
type ContentBlockParam = Anthropic.Messages.ContentBlockParam;
type TextBlockParam = Anthropic.Messages.TextBlockParam;
type ToolParam = Anthropic.Messages.Tool;

const EPHEMERAL = { type: "ephemeral" } as const;

/**
 * Traduce la petición canónica a parámetros de la Messages API.
 *
 * Breakpoints de caché (máx. 4 por petición):
 *  1. última tool          -> cachea definiciones de tools
 *  2. última parte `cache` -> cachea el prefijo estable del system prompt
 *  3. último bloque del último mensaje -> caché incremental de la conversación
 */
export function toAnthropicParams(req: CanonicalRequest, useCache = true): CreateParams {
  const tools: ToolParam[] = req.tools.map((t, i) => ({
    name: t.name,
    description: t.description,
    input_schema: t.inputSchema as ToolParam["input_schema"],
    ...(useCache && i === req.tools.length - 1 ? { cache_control: EPHEMERAL } : {}),
  }));

  const lastCachedSystem = useCache ? req.system.map((p) => !!p.cache).lastIndexOf(true) : -1;
  const system: TextBlockParam[] = req.system.map((p, i) => ({
    type: "text",
    text: p.text,
    ...(i === lastCachedSystem ? { cache_control: EPHEMERAL } : {}),
  }));

  const messages: MessageParam[] = req.messages.map((m, mi) => {
    const isLast = mi === req.messages.length - 1;
    return {
      role: m.role,
      content: m.content.map((b, bi) =>
        blockToParam(b, useCache && isLast && bi === m.content.length - 1),
      ),
    };
  });

  const params: CreateParams = {
    model: req.model,
    max_tokens: req.maxTokens,
    system,
    tools,
    messages,
  };
  if (req.thinking?.type === "adaptive") params.thinking = { type: "adaptive" };
  if (req.thinking?.type === "budget")
    params.thinking = { type: "enabled", budget_tokens: req.thinking.budgetTokens };
  return params;
}

function blockToParam(b: Block, cache: boolean): ContentBlockParam {
  const cc = cache ? { cache_control: EPHEMERAL } : {};
  switch (b.type) {
    case "text":
      return { type: "text", text: b.text, ...cc };
    case "thinking":
      // Nunca se cachea ni se modifica: se reenvía tal cual con su firma.
      return { type: "thinking", thinking: b.thinking, signature: b.signature };
    case "redacted_thinking":
      return { type: "redacted_thinking", data: b.data };
    case "tool_use":
      return { type: "tool_use", id: b.id, name: b.name, input: b.input as Record<string, unknown>, ...cc };
    case "tool_result":
      return {
        type: "tool_result",
        tool_use_id: b.tool_use_id,
        content: b.content,
        ...(b.is_error ? { is_error: true } : {}),
        ...cc,
      };
    case "image":
      return {
        type: "image",
        source: { type: "base64", media_type: b.mediaType, data: b.data },
        ...cc,
      };
  }
}

/** Respuesta de la API -> formato canónico. Bloques desconocidos (server tools) se descartan. */
export function fromAnthropicContent(content: Anthropic.Messages.ContentBlock[]): Block[] {
  const out: Block[] = [];
  for (const b of content) {
    if (b.type === "text") out.push({ type: "text", text: b.text });
    // Sin firma (backends no Anthropic tras un gateway) el bloque no se puede reenviar: se descarta.
    else if (b.type === "thinking" && b.signature) out.push({ type: "thinking", thinking: b.thinking, signature: b.signature });
    else if (b.type === "redacted_thinking") out.push({ type: "redacted_thinking", data: b.data });
    else if (b.type === "tool_use") out.push({ type: "tool_use", id: b.id, name: b.name, input: b.input });
  }
  return out;
}

function mapStop(s: string | null | undefined): StopReason {
  switch (s) {
    case "end_turn":
    case "tool_use":
    case "max_tokens":
    case "stop_sequence":
    case "pause_turn":
    case "refusal":
      return s;
    case "model_context_window_exceeded":
      return "max_tokens";
    default:
      return "other";
  }
}

function mapUsage(u: Anthropic.Messages.Usage): Usage {
  return {
    inputTokens: u.input_tokens,
    outputTokens: u.output_tokens,
    cacheReadTokens: u.cache_read_input_tokens ?? 0,
    cacheWriteTokens: u.cache_creation_input_tokens ?? 0,
  };
}

/**
 * GET /v1/models -> ModelInfo. Tolera el formato OpenAI que devuelven LiteLLM y otros
 * gateways (`created` en epoch, `owned_by`, sin `display_name`).
 */
export function fromAnthropicModel(m: Record<string, unknown>): ModelInfo {
  const str = (v: unknown) => (typeof v === "string" && v ? v : undefined);
  const num = (v: unknown) => (typeof v === "number" && v > 0 ? v : undefined);
  const createdAt =
    str(m.created_at) ?? (num(m.created) ? new Date((m.created as number) * 1000).toISOString() : undefined);
  const lifecycle = m.lifecycle === "active" || m.lifecycle === "deprecated" || m.lifecycle === "retired" ? m.lifecycle : undefined;
  const out: ModelInfo = { id: String(m.id) };
  const displayName = str(m.display_name);
  const contextWindow = num(m.max_input_tokens);
  const maxOutputTokens = num(m.max_tokens);
  const ownedBy = str(m.owned_by);
  if (displayName && displayName !== out.id) out.displayName = displayName;
  if (createdAt) out.createdAt = createdAt;
  if (contextWindow) out.contextWindow = contextWindow;
  if (maxOutputTokens) out.maxOutputTokens = maxOutputTokens;
  if (lifecycle) out.lifecycle = lifecycle;
  if (ownedBy) out.ownedBy = ownedBy;
  return out;
}

export interface AnthropicProviderOptions {
  /** Se envía como `x-api-key` (auth "x-api-key") o `Authorization: Bearer` (auth "bearer"). */
  apiKey?: string;
  auth?: "x-api-key" | "bearer";
  baseURL?: string;
  headers?: Record<string, string>;
  /** false: no se envía cache_control (backends que no lo soportan). */
  cache?: boolean;
  maxRetries?: number;
  contextWindow?: number;
}

export class AnthropicProvider implements Provider {
  readonly id = "anthropic";
  readonly capabilities: ProviderCapabilities;
  private client: Anthropic;
  private useCache: boolean;

  constructor(opts: AnthropicProviderOptions = {}) {
    // Sin clave explícita, el SDK lee ANTHROPIC_API_KEY o, si no existe, ANTHROPIC_AUTH_TOKEN (Bearer).
    const credential =
      opts.apiKey === undefined ? {} : opts.auth === "bearer" ? { authToken: opts.apiKey } : { apiKey: opts.apiKey };
    this.client = new Anthropic({
      ...credential,
      ...(opts.baseURL ? { baseURL: opts.baseURL } : {}),
      ...(opts.headers ? { defaultHeaders: opts.headers } : {}),
      maxRetries: opts.maxRetries ?? 4, // el SDK hace backoff exponencial en 429/5xx
    });
    this.useCache = opts.cache ?? true;
    this.capabilities = {
      cache: this.useCache,
      thinking: true,
      parallelTools: true,
      contextWindow: opts.contextWindow ?? 200_000,
    };
  }

  async *stream(req: CanonicalRequest, signal: AbortSignal): AsyncIterable<ProviderEvent> {
    const stream = this.client.messages.stream(toAnthropicParams(req, this.useCache), { signal });

    for await (const ev of stream) {
      if (ev.type === "content_block_start" && ev.content_block.type === "tool_use") {
        yield { t: "tool_use_start", id: ev.content_block.id, name: ev.content_block.name };
      } else if (ev.type === "content_block_delta") {
        if (ev.delta.type === "text_delta") yield { t: "text_delta", text: ev.delta.text };
        else if (ev.delta.type === "thinking_delta") yield { t: "thinking_delta", text: ev.delta.thinking };
        // input_json_delta: el SDK acumula y parsea el JSON parcial; usamos el final.
      }
    }

    const final = await stream.finalMessage();
    const message: Message = { role: "assistant", content: fromAnthropicContent(final.content) };
    yield { t: "message_end", message, stopReason: mapStop(final.stop_reason), usage: mapUsage(final.usage) };
  }

  async listModels(signal?: AbortSignal): Promise<ModelInfo[]> {
    const out: ModelInfo[] = [];
    // El SDK pagina solo; sin `has_more` (LiteLLM) se queda en la primera página.
    for await (const m of this.client.models.list({ limit: 1000 }, signal ? { signal } : {}))
      out.push(fromAnthropicModel(m as unknown as Record<string, unknown>));
    return out;
  }

  async countTokens(req: CanonicalRequest): Promise<number> {
    const p = toAnthropicParams(req, false);
    const res = await this.client.messages.countTokens({
      model: p.model,
      system: p.system,
      tools: p.tools,
      messages: p.messages,
    });
    return res.input_tokens;
  }
}
