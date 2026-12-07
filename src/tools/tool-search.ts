import { z } from "zod";
import type { ToolRegistry } from "./registry.js";
import { type Tool, defineTool, toolSpec } from "./types.js";

export const TOOL_SEARCH = "ToolSearch";

/**
 * Carga diferida de schemas: las tools diferidas no van en la petición; el modelo ve sus nombres en la descripción de
 * esta tool y pide los schemas que necesita. Las que devuelve quedan activadas desde la siguiente petición.
 */
export function createToolSearchTool(registry: ToolRegistry): Tool {
  return defineTool({
    name: TOOL_SEARCH,
    get description() {
      const names = registry.pendingDeferred();
      return [
        "Some tools are deferred: their names are listed below, but their schemas are not loaded, so you cannot call them correctly yet.",
        "Call this tool to load the ones you need; after it returns, they are available as normal tools.",
        'Query forms: "select:name1,name2" loads those exact tools; otherwise, keywords matched against tool names and descriptions.',
        "",
        `Deferred tools: ${names.length ? names.join(", ") : "(none left)"}`,
      ].join("\n");
    },
    schema: z.object({
      query: z.string().min(1).describe('"select:<name>[,<name>...]" or keywords'),
      max_results: z.number().int().positive().max(20).optional().describe("Default 5"),
    }),
    readOnly: true,
    permissionTarget: () => ({ kind: "internal" }),
    async run(input) {
      const pending = registry.pendingDeferred().map((n) => registry.get(n)!);
      let hits: Tool[];
      if (input.query.startsWith("select:")) {
        const wanted = input.query.slice(7).split(",").map((s) => s.trim()).filter(Boolean);
        hits = pending.filter((t) => wanted.includes(t.name));
        const unknown = wanted.filter((w) => !hits.some((t) => t.name === w) && !registry.get(w));
        if (unknown.length && !hits.length) return { content: `No deferred tools named: ${unknown.join(", ")}`, isError: true };
      } else {
        const words = input.query.toLowerCase().split(/\s+/).filter(Boolean);
        const score = (t: Tool) => words.reduce((n, w) => n + (t.name.toLowerCase().includes(w) ? 2 : 0) + (t.description.toLowerCase().includes(w) ? 1 : 0), 0);
        hits = pending
          .map((t) => [t, score(t)] as const)
          .filter(([, s]) => s > 0)
          .sort((a, b) => b[1] - a[1])
          .slice(0, input.max_results ?? 5)
          .map(([t]) => t);
      }
      if (!hits.length) return { content: "No matching deferred tools." };
      registry.activate(hits.map((t) => t.name));
      return { content: `Loaded ${hits.length} tool(s); call them directly from now on.\n\n${hits.map((t) => JSON.stringify(toolSpec(t))).join("\n")}` };
    },
  });
}
