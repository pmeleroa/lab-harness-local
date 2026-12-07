import { describe, expect, it } from "vitest";
import { banner } from "../src/ui/banner.js";

describe("banner", () => {
  it("todas las filas del logo miden lo mismo y sin color no hay escapes", () => {
    const rows = banner({ columns: 120 }).split("\n").filter((l) => l.trim());
    expect(rows).toHaveLength(6);
    expect(new Set(rows.map((r) => [...r].length)).size).toBe(1);
    expect(banner({ columns: 120 })).not.toContain("\x1b");
  });

  it("en terminales estrechos usa la versión corta", () => {
    expect(banner({ columns: 40 }).trim()).toBe("▌harness");
  });

  it("con color aplica degradado truecolor y resetea", () => {
    const out = banner({ columns: 120, color: true });
    expect(out).toContain("\x1b[38;2;0;210;255m");
    expect(out).toContain("\x1b[0m");
  });
});
