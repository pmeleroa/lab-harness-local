import { mkdtempSync, readFileSync, realpathSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import type { AgentEvent } from "../src/core/events.js";
import { type Harness, type HarnessOptions, createHarness } from "../src/index.js";
import type { ProviderEvent } from "../src/providers/canonical.js";
import { ChunkAccumulator } from "../src/providers/openai.js";
import { JsonlSessionStore } from "../src/session/jsonl-store.js";
import { TuiModel } from "../src/tui/model.js";
import { plain } from "../src/ui/theme.js";
import { contentChunk, fakeOpenAIServer, finishChunk, reasoningChunk } from "./fake-openai-server.js";

const tmp = () => realpathSync(mkdtempSync(path.join(os.tmpdir(), "lab-reasoning-")));
let harnesses: Harness[] = [];
const servers: { close(): Promise<void> }[] = [];
afterEach(async () => {
  for (const h of harnesses) h.dispose();
  harnesses = [];
  await Promise.all(servers.splice(0).map((s) => s.close()));
});

const THOUGHT = "El usuario saluda. Contesto corto.";

/** Un servidor que razona antes de contestar, como `qwen3:8b` en Ollama (campo `reasoning`). */
async function thinkingServer() {
  const s = await fakeOpenAIServer((n) => [reasoningChunk(`${THOUGHT.slice(0, 12)}`), reasoningChunk(`${THOUGHT.slice(12)} (${n})`), contentChunk(`Hola ${n}.`), finishChunk("stop")]);
  servers.push(s);
  return s;
}

async function start(url: string, o: Partial<HarnessOptions> = {}) {
  const h = await createHarness({ workspace: o.workspace ?? tmp(), sandbox: "none", mcp: false, baseURL: url, config: { contextWindow: 16_384 }, ...o });
  harnesses.push(h);
  const events: AgentEvent[] = [];
  h.bus.on((e) => events.push(e));
  return { h, events };
}

const fileOf = (h: Harness) => (h.session as JsonlSessionStore).file;

describe("el razonamiento del modelo", () => {
  it("el adaptador lo lee de `reasoning` y de `reasoning_content`, y no lo mete en el mensaje", () => {
    const acc = new ChunkAccumulator();
    const events: ProviderEvent[] = [];
    for (const c of [
      { choices: [{ delta: { reasoning: "Ollama " } }] },
      { choices: [{ delta: { reasoning_content: "vLLM" } }] },
      { choices: [{ delta: { content: "respuesta" }, finish_reason: "stop" }] },
    ])
      events.push(...acc.push(c));
    events.push(acc.end());
    expect(events.filter((e) => e.t === "thinking_delta").map((e) => (e as { text: string }).text)).toEqual(["Ollama ", "vLLM"]);
    const end = events.at(-1);
    expect(end?.t === "message_end" && end.message.content).toEqual([{ type: "text", text: "respuesta" }]);
  });

  it("llega como thinking_delta y se guarda en un registro reasoning por turno, aparte del mensaje", async () => {
    const s = await thinkingServer();
    const { h, events } = await start(s.url);
    await h.agent.run("hola");
    expect(events.filter((e) => e.t === "thinking_delta").map((e) => (e as { text: string }).text).join("")).toBe(`${THOUGHT} (1)`);
    const records = JsonlSessionStore.readRecords(fileOf(h));
    expect(records.filter((r) => r.type === "reasoning")).toEqual([expect.objectContaining({ type: "reasoning", turn: 1, text: `${THOUGHT} (1)` })]);
    // Va antes de su mensaje (y de su usage), y el mensaje solo lleva el texto.
    const i = records.findIndex((r) => r.type === "reasoning");
    expect(records.slice(i + 1).map((r) => r.type)).toEqual(["usage", "message"]);
    expect(records.at(-1)).toMatchObject({ type: "message", message: { role: "assistant", content: [{ type: "text", text: "Hola 1." }] } });
  });

  it("la petición siguiente no lo lleva: nunca se reenvía al modelo", async () => {
    const s = await thinkingServer();
    const { h } = await start(s.url);
    await h.agent.run("hola");
    await h.agent.run("otra vez");
    expect(JSON.stringify(s.requests[1]!.messages)).not.toContain(THOUGHT);
    expect(JSON.stringify(s.requests[1]!.messages)).toContain("Hola 1.");
  });

  it("retomar no lo carga: se guarda, pero no se restaura", async () => {
    const s = await thinkingServer();
    const first = await start(s.url);
    await first.h.agent.run("hola");
    expect(readFileSync(fileOf(first.h), "utf8")).toContain(THOUGHT);
    expect(JSON.stringify(JsonlSessionStore.readMessages(fileOf(first.h)))).not.toContain(THOUGHT);

    const again = await start(s.url, { workspace: first.h.workspace, continueLatest: true });
    expect(JSON.stringify(again.h.agent.messages)).not.toContain(THOUGHT);
    await again.h.agent.run("sigue");
    expect(JSON.stringify(s.requests.at(-1)!.messages)).not.toContain(THOUGHT);
  });

  it("la TUI lo enseña atenuado mientras llega y deja una línea con su tamaño al acabar", async () => {
    const s = await thinkingServer();
    const { h } = await start(s.url);
    const model = new TuiModel({ theme: plain });
    const seen: string[] = [];
    model.subscribe(() => {
      const t = model.getSnapshot().thinking;
      if (t && seen.at(-1) !== t) seen.push(t);
    });
    h.bus.on(model.onEvent);
    await h.agent.run("hola");
    expect(seen.at(-1)).toBe(`${THOUGHT} (1)`);
    expect(model.getSnapshot().thinking).toBe("");
    const history = model.getSnapshot().history.map((x) => x.text);
    expect(history).toContain(`✻ razonamiento · ~${Math.ceil(`${THOUGHT} (1)`.length / 4)} tokens`);
    expect(history.join("\n")).toContain("Hola 1.");
    expect(history.join("\n")).not.toContain(THOUGHT);
  });
});
