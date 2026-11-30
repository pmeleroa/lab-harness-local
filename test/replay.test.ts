import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { createHarness } from "../src/index.js";
import { JsonlSessionStore, type SessionRecord, listSessions } from "../src/session/jsonl-store.js";
import { replaySession, replaySteps } from "../src/session/replay.js";
import type { Block } from "../src/providers/canonical.js";
import { FakeProvider, type Script, text, use } from "./fake-provider.js";

function workspace(files: Record<string, string> = {}): string {
  const dir = mkdtempSync(path.join(os.tmpdir(), "harness-replay-"));
  for (const [f, c] of Object.entries(files)) writeFileSync(path.join(dir, f), c);
  return dir;
}

const isSummaryRequest = (t: { type: string; text?: string } | undefined) => t?.type === "text" && !!t.text?.includes("<summary></summary>");

/** Graba una sesión real (en disco) con el guion dado y devuelve su fichero. */
async function record(ws: string, script: Script, prompts: (string | "/compact")[], config = {}): Promise<string> {
  const h = await createHarness({ workspace: ws, sandbox: "none", skills: false, agents: false, permissionMode: "bypass", provider: new FakeProvider(script), config });
  try {
    for (const p of prompts) {
      if (p === "/compact") await h.agent.compact();
      else await h.agent.run(p);
    }
    return (h.session as JsonlSessionStore).file;
  } finally {
    h.dispose();
  }
}

/** Lee un fichero y responde; con el resumen pedido, lo da. */
const reader: Script = (req) => {
  const last = req.messages.at(-1)!.content.at(-1);
  if (isSummaryRequest(last as { type: string; text?: string })) return { content: [text("<summary>leído a.txt</summary>")] };
  if (last?.type === "tool_result") return { content: [text("hecho")] };
  return { content: [text("voy"), use(`t${req.messages.length}`, "Read", { file_path: "a.txt" })] };
};

describe("replay (stub)", () => {
  it("reproduce una sesión con tools y /compact sin divergencias, sin tocar el modelo ni el disco", async () => {
    const ws = workspace({ "a.txt": "uno\n" });
    const file = await record(ws, reader, ["lee a", "/compact", "otra vez"]);
    // Si las tools se ejecutasen de verdad, el resultado cambiaría.
    writeFileSync(path.join(ws, "a.txt"), "CAMBIADO\n");

    const report = await replaySession({ workspace: ws, file });
    expect(report.divergence).toBeNull();
    expect(report).toMatchObject({ runs: 2, turns: 4, toolCalls: 2, compactions: 1, cut: 0 });
  });

  it("separa el /compact manual de la compaction automática a mitad de run", () => {
    const at = "2026-10-01T10:00:00.000Z";
    const msg = (role: "user" | "assistant", content: Block[]): SessionRecord => ({ type: "message", ts: at, message: { role, content } });
    const steps = replaySteps([
      msg("user", [text("p1")]),
      msg("assistant", [use("a", "Read", {})]),
      msg("user", [{ type: "tool_result", tool_use_id: "a", content: "x" }]),
      { type: "compact", ts: at, summary: "auto" },
      msg("assistant", [text("fin")]),
      { type: "compact", ts: at, summary: "manual" },
      msg("user", [text("p2")]),
      msg("assistant", [text("ok")]),
    ]);
    expect(steps.map((s) => (s.kind === "compact" ? "compact" : `run:${s.responses.map((r) => r.kind).join(",")}`))).toEqual([
      "run:assistant,compact,assistant",
      "compact",
      "run:assistant",
    ]);
  });

  it("reproduce la compaction automática con la misma configuración, y diverge sin ella", async () => {
    const ws = workspace({ "a.txt": `${"x".repeat(79)}\n`.repeat(200) });
    const config = { contextWindow: 20_000, maxTokens: 4_000, context: { maxToolResultTokens: 25_000, clearAt: 0.99, compactAt: 0.2, keepToolResults: 6 } };
    const file = await record(ws, reader, ["lee a", "y otra"], config);
    const records = JsonlSessionStore.readRecords(file);
    expect(records.some((r) => r.type === "compact")).toBe(true);

    expect((await replaySession({ workspace: ws, file, config })).divergence).toBeNull();
    const off = await replaySession({ workspace: ws, file });
    expect(off.divergence?.actual).toMatch(/model turn|compaction|ended/);
  });

  it("detecta que el loop ya no produce lo grabado", async () => {
    const ws = workspace({ "a.txt": "uno\n" });
    const file = await record(ws, reader, ["lee a"]);
    // Un tool_result que ya no empareja con su tool_use: el loop pondrá otro.
    writeFileSync(file, readFileSync(file, "utf8").replace(/"tool_use_id":"(t\d+)"/, '"tool_use_id":"$1-x"'));
    const report = await replaySession({ workspace: ws, file });
    expect(report.divergence).not.toBeNull();
    expect(report.divergence!.expected).toContain("tool_result t1-x");
  });

  it("un run cortado en el original (sin respuesta tras las tools) no es divergencia", async () => {
    const ws = workspace({ "a.txt": "uno\n" });
    const file = await record(ws, reader, ["lee a"]);
    const lines = readFileSync(file, "utf8").trimEnd().split("\n");
    // Quita la última respuesta (y su usage): como si se hubiera interrumpido tras ejecutar la tool.
    writeFileSync(file, `${lines.slice(0, -2).join("\n")}\n`);
    const report = await replaySession({ workspace: ws, file });
    expect(report.cut).toBe(1);
    expect(report.divergence).toBeNull();
  });

  it("--until reproduce solo los primeros prompts", async () => {
    const ws = workspace({ "a.txt": "uno\n" });
    const file = await record(ws, reader, ["lee a", "otra vez", "y otra"]);
    const report = await replaySession({ workspace: ws, file, until: 1 });
    expect(report.runs).toBe(1);
    expect(report.divergence).toBeNull();
  });
});

describe("fork", () => {
  it("/fork sigue en una copia: el original no cambia", async () => {
    const ws = workspace();
    const h = await createHarness({ workspace: ws, sandbox: "none", skills: false, agents: false, provider: new FakeProvider(() => ({ content: [text("ok")] })) });
    try {
      await h.agent.run("uno");
      await h.agent.run("dos");
      const original = h.session.id;
      const before = readFileSync((h.session as JsonlSessionStore).file, "utf8");

      const f = h.fork(1);
      expect(f.forkedFrom).toBe(original);
      expect(h.session.id).toBe(f.id);
      expect(f.prompts).toBe(1);
      expect(h.agent.messages).toHaveLength(2);
      await h.agent.run("tres");

      expect(readFileSync(path.join(h.sessionsDir, `${original}.jsonl`), "utf8")).toBe(before);
      const all = listSessions(h.sessionsDir);
      expect(all.find((s) => s.id === f.id)!.prompts).toBe(2);
      expect(all.find((s) => s.id === original)!.prompts).toBe(2);
      expect(() => h.fork(5)).toThrow(/solo tiene/);
    } finally {
      h.dispose();
    }
  });

  it("--fork-session con --continue escribe en una sesión nueva", async () => {
    const ws = workspace();
    const provider = new FakeProvider(() => ({ content: [text("ok")] }));
    const first = await createHarness({ workspace: ws, sandbox: "none", skills: false, agents: false, provider });
    await first.agent.run("uno");
    const original = first.session.id;
    first.dispose();

    const second = await createHarness({ workspace: ws, sandbox: "none", skills: false, agents: false, provider, continueLatest: true, forkSession: true });
    try {
      expect(second.session.id).not.toBe(original);
      expect(second.resumed?.forkedFrom).toBe(original);
      await second.agent.run("dos");
      expect(listSessions(second.sessionsDir).map((s) => s.prompts).sort()).toEqual([1, 2]);
    } finally {
      second.dispose();
    }
  });
});
