import { mkdtempSync, readFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createHarness } from "../src/index.js";
import type { ModelInfo } from "../src/providers/canonical.js";
import { type ReplContext, type SelectRequest, createCommands } from "../src/repl/commands.js";
import { listSessions } from "../src/session/jsonl-store.js";
import { TuiModel } from "../src/tui/model.js";
import { UsageMeter } from "../src/ui/footer.js";
import { plain } from "../src/ui/theme.js";
import { FakeProvider, text } from "./fake-provider.js";

const tmp = (p: string) => mkdtempSync(path.join(os.tmpdir(), p));
const catalog: ModelInfo[] = [
  { id: "local-qwen", contextWindow: 32_000 },
  { id: "local-chat", contextWindow: 64_000 },
];

async function setup(select?: ReplContext["select"]) {
  const provider = new FakeProvider(() => ({ content: [text("ok")] }));
  Object.assign(provider, { listModels: async () => catalog });
  const h = await createHarness({ workspace: tmp("harness-model-"), sandbox: "none", provider, model: "local-qwen" });
  const lines: string[] = [];
  const io = { out: (s: string) => lines.push(s), err: (s: string) => lines.push(s), outTheme: plain, errTheme: plain, width: () => 100 };
  const ctx: ReplContext = { h, meter: new UsageMeter(h.session.id), contextWindow: () => h.agent.contextWindow, io, ...(select ? { select } : {}) };
  return { h, provider, ctx, lines, commands: createCommands(h) };
}

describe("/model", () => {
  let home: string;
  beforeEach(() => {
    home = tmp("harness-home-");
    vi.stubEnv("HOME", home);
  });
  afterEach(() => vi.unstubAllEnvs());

  it("con id cambia el modelo de las peticiones siguientes, la ventana y el defecto de usuario", async () => {
    const { h, provider, ctx, lines, commands } = await setup();
    await h.agent.run("antes");
    await commands.handle("/model local-chat", ctx);
    await h.agent.run("después");
    try {
      expect(provider.requests.map((r) => r.model)).toEqual(["local-qwen", "local-chat"]);
      // El system prompt del lab no nombra el modelo: no cambia con él.
      expect(provider.requests[1]!.system).toEqual(provider.requests[0]!.system);
      expect(h.model).toBe("local-chat");
      expect(h.agent.contextWindow).toBe(64_000);
      expect(JSON.parse(readFileSync(path.join(home, ".harness", "settings.json"), "utf8"))).toEqual({ model: "local-chat" });
      expect(listSessions(h.sessionsDir)[0]!.model).toBe("local-chat");
      expect(lines.join("")).toContain("✓ modelo: local-chat");
    } finally {
      h.dispose();
    }
  });

  it("sin id abre el selector con el modelo actual marcado; cancelar no cambia nada", async () => {
    const asked: SelectRequest[] = [];
    const { h, ctx, commands } = await setup(async (req) => (asked.push(req), null));
    await commands.handle("/model", ctx);
    try {
      expect(asked[0]!.current).toBe("local-qwen");
      expect(asked[0]!.options.map((o) => o.value)).toEqual(["local-qwen", "local-chat"]);
      expect(h.model).toBe("local-qwen");
    } finally {
      h.dispose();
    }
  });

  it("un id fuera del catálogo se acepta con aviso (alias de gateway)", async () => {
    const { h, ctx, lines, commands } = await setup();
    await commands.handle("/model mi-alias", ctx);
    try {
      expect(h.model).toBe("mi-alias");
      expect(lines.join("")).toContain("no aparece en el catálogo");
    } finally {
      h.dispose();
    }
  });
});

describe("TuiModel.requestSelect", () => {
  it("queda pendiente hasta que la vista contesta", async () => {
    const m = new TuiModel({ theme: plain });
    const p = m.requestSelect({ title: "x", options: [{ value: "a", label: "a" }] });
    expect(m.getSnapshot().select?.req.title).toBe("x");
    m.answerSelect("a");
    expect(await p).toBe("a");
    expect(m.getSnapshot().select).toBeNull();
  });
});
