import { stripVTControlCharacters } from "node:util";
import { describe, expect, it } from "vitest";
import type { AgentEvent } from "../src/core/events.js";
import type { Usage } from "../src/providers/canonical.js";
import { UsageMeter, compact, contextBar, duration, formatFooter } from "../src/ui/footer.js";
import { createTheme } from "../src/ui/theme.js";

const usage = (i: number, o: number, cr = 0, cw = 0): Usage => ({
  inputTokens: i,
  outputTokens: o,
  cacheReadTokens: cr,
  cacheWriteTokens: cw,
});

/** Reproduce una tarea con reloj manual: 2 turnos de modelo de 1s y una tool de 3s. */
function runTask(meter: UsageMeter, clock: { t: number }, turns: Usage[]): ReturnType<UsageMeter["onEvent"]> {
  const ev = (e: AgentEvent, advance = 0) => {
    clock.t += advance;
    return meter.onEvent(e);
  };
  turns.forEach((u, i) => {
    ev({ t: "state", state: "awaiting_model" });
    ev({ t: "turn_end", turn: i + 1, usage: u }, 1_000);
    if (i < turns.length - 1) {
      ev({ t: "state", state: "executing_tools" });
      ev({ t: "tool_end", call: { type: "tool_use", id: "t", name: "Read", input: {} }, result: { type: "tool_result", tool_use_id: "t", content: "" }, durationMs: 3_000 }, 3_000);
    }
  });
  ev({ t: "state", state: "done" });
  const total = turns.reduce((a, u) => usage(a.inputTokens + u.inputTokens, a.outputTokens + u.outputTokens, a.cacheReadTokens + u.cacheReadTokens), usage(0, 0));
  return ev({ t: "run_end", reason: "end_turn", usage: total, turns: turns.length });
}

describe("UsageMeter", () => {
  it("mide la tarea y acumula la sesión", () => {
    const clock = { t: 0 };
    const meter = new UsageMeter("sess-1", () => clock.t);
    const run = runTask(meter, clock, [usage(1_000, 50), usage(200, 150, 1_000)])!;
    expect(run).toMatchObject({ turns: 2, toolCalls: 1, durationMs: 5_000, modelMs: 2_000 });
    expect(meter.session).toMatchObject({ prompts: 1, contextTokens: 1_350 });

    runTask(meter, clock, [usage(100, 10, 1_350)]);
    expect(meter.session.prompts).toBe(2);
    expect(meter.session.usage.outputTokens).toBe(210);
    expect(meter.session.contextTokens).toBe(1_460);

    meter.reset("sess-2");
    expect(meter.session).toMatchObject({ id: "sess-2", prompts: 0, contextTokens: 0 });
  });
});

describe("formatFooter", () => {
  const run = { reason: "end_turn" as const, turns: 3, toolCalls: 4, durationMs: 12_400, modelMs: 10_000, usage: usage(300, 820, 1_700, 100), subagents: 0, subagentUsage: usage(0, 0) };
  const session = { id: "7f3a91c2-xxxx", prompts: 6, usage: usage(10_000, 3_100, 8_200), contextTokens: 14_000 };

  it("línea de tarea y línea de sesión con el contexto ocupado", () => {
    const out = formatFooter(run, { contextWindow: 128_000, cache: true, width: 200, session });
    expect(out).toBe(
      "╰─ ✓ end_turn   ↻ 3 turnos   ◇ 4 tools   ◷ 12.4s   » 82 tok/s   ↑ 2.1k  ↓ 820   ◉ 81% caché\n" +
        "   sesión 7f3a91c2  ·  6 prompts  ·  ↑ 18k  ↓ 3.1k  ·  ctx ▕█▊░░░░░░░░░░░░░░▏ 14k/128k 11%\n",
    );
  });

  it("con modelo, lo muestra tras el estado", () => {
    const out = formatFooter(run, { model: "local-chat", contextWindow: 128_000, cache: true, width: 200 });
    expect(out).toMatch(/^╰─ ✓ end_turn   ◆ local-chat   ↻ 3 turnos/);
  });

  it("sin caché ni sesión (headless) se queda en una línea", () => {
    const out = formatFooter({ ...run, toolCalls: 0 }, { contextWindow: 128_000, cache: false, width: 200 });
    expect(out.trimEnd().split("\n")).toHaveLength(1);
    expect(out).not.toContain("caché");
    expect(out).not.toContain("tools");
  });

  it("en un terminal estrecho quita primero lo menos importante", () => {
    const out = formatFooter(run, { contextWindow: 128_000, cache: true, width: 60, session });
    const [l1, l2] = out.trimEnd().split("\n");
    expect(l1).toContain("✓ end_turn");
    expect(l1).toContain("↑ 2.1k");
    expect(l1).not.toContain("tok/s");
    expect(l2).toContain("ctx");
    for (const l of [l1!, l2!]) expect(stripVTControlCharacters(l).length).toBeLessThan(60);
  });

  it("con el contexto casi lleno sugiere /clear y lo pinta en rojo", () => {
    const t = createTheme(true);
    const out = formatFooter(run, { contextWindow: 16_000, cache: false, width: 200, session }, t);
    expect(stripVTControlCharacters(out)).toContain("88% → /clear");
    expect(out).toContain("\x1b[31m");
  });

  it("estados distintos de end_turn cambian el icono", () => {
    expect(formatFooter({ ...run, reason: "aborted" }, { contextWindow: 1, cache: false })).toMatch(/^╰─ ■ aborted/);
    expect(formatFooter({ ...run, reason: "max_turns" }, { contextWindow: 1, cache: false })).toMatch(/^╰─ ▲ max_turns/);
  });
});

describe("helpers", () => {
  it("compact, duration y la barra", () => {
    expect([999, 2_100, 18_234, 1_250_000].map(compact)).toEqual(["999", "2.1k", "18k", "1.3M"]);
    expect([820, 12_400, 125_000].map(duration)).toEqual(["820ms", "12.4s", "2m 05s"]);
    const plain = createTheme(false);
    expect(contextBar(0, 4, plain)).toBe("▕░░░░▏");
    expect(contextBar(0.5, 4, plain)).toBe("▕██░░▏");
    expect(contextBar(1, 4, plain)).toBe("▕████▏");
    expect(contextBar(0.3, 4, plain)).toBe("▕█▎░░▏");
  });
});
