import http from "node:http";
import type { AddressInfo } from "node:net";

/** Un chunk de `/v1/chat/completions` en streaming, tal como lo manda Ollama. */
export type Chunk = Record<string, unknown>;

/** Lo que responde el servidor a la petición número `n` (desde 1): los chunks de un stream. */
export type ServerScript = (n: number, body: { messages: unknown[]; max_tokens?: number }) => Chunk[];

export const contentChunk = (text: string): Chunk => ({ choices: [{ delta: { content: text } }] });
export const reasoningChunk = (text: string): Chunk => ({ choices: [{ delta: { reasoning: text } }] });
export const toolCallChunk = (id: string, name: string, args: unknown): Chunk => ({
  choices: [{ delta: { tool_calls: [{ index: 0, id, function: { name, arguments: JSON.stringify(args) } }] } }],
});
/** El final de un stream. Sin `usage`, el servidor pone uno realista: los tokens de entrada crecen con la petición. */
export const finishChunk = (reason: string, usage?: { prompt_tokens: number; completion_tokens: number }): Chunk => ({
  choices: [{ delta: {}, finish_reason: reason }],
  ...(usage ? { usage } : { usage: "auto" }),
});

/**
 * Un servidor compatible con `/v1/chat/completions` (SSE) y `/v1/models`, para probar la CLI como proceso, sin modelo.
 * Guarda el cuerpo de cada petición.
 */
export async function fakeOpenAIServer(script: ServerScript, models: string[] = ["qwen2.5:7b", "qwen3:8b"]) {
  const requests: { messages: unknown[]; max_tokens?: number; model?: string }[] = [];
  const server = http.createServer((req, res) => {
    if (req.method === "GET" && req.url?.endsWith("/models")) {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ object: "list", data: models.map((id) => ({ id, object: "model", owned_by: "library" })) }));
      return;
    }
    let raw = "";
    req.on("data", (c) => (raw += c));
    req.on("end", () => {
      const body = JSON.parse(raw) as { messages: unknown[]; max_tokens?: number; model?: string };
      requests.push(body);
      res.writeHead(200, { "content-type": "text/event-stream" });
      // Como un servidor real: los tokens de entrada son los de la petición (aquí, un cuarto de sus caracteres).
      const auto = { prompt_tokens: Math.ceil(raw.length / 4), completion_tokens: 10 };
      for (const c of script(requests.length, body)) res.write(`data: ${JSON.stringify(c.usage === "auto" ? { ...c, usage: auto } : c)}\n\n`);
      res.end("data: [DONE]\n\n");
    });
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  const { port } = server.address() as AddressInfo;
  return { url: `http://127.0.0.1:${port}/v1`, requests, close: () => new Promise<void>((r) => server.close(() => r())) };
}
