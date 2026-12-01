import type { TaskInfo } from "../core/background.js";
import { duration } from "./footer.js";
import { type Theme, plain } from "./theme.js";

const clip = (s: string, n: number) => (s.length > n ? `${s.slice(0, n - 1)}…` : s);

/** Listado de /tasks: las tareas en segundo plano de la sesión, primero las que siguen en marcha. */
export function formatTasks(tasks: TaskInfo[], o: { width?: number; now?: number } = {}, t: Theme = plain): string {
  if (!tasks.length) return `${t.muted("No hay tareas en segundo plano en esta sesión.")}\n`;
  const now = o.now ?? Date.now();
  const sorted = [...tasks.filter((x) => x.status === "running"), ...tasks.filter((x) => x.status !== "running")];
  const tagW = Math.max(...sorted.map((x) => x.kind.length + 9));
  const descW = Math.max(20, (o.width ?? 100) - tagW - 30);
  const out = [""];
  for (const x of sorted) {
    const icon = x.status === "running" ? t.accent("◦") : x.status === "completed" ? t.ok("✓") : x.status === "killed" ? t.warn("■") : t.error("✗");
    const state =
      x.status === "running"
        ? t.accent("en marcha")
        : x.status === "killed"
          ? t.warn("parada")
          : x.status === "completed"
            ? t.ok("terminó")
            : t.error("falló");
    const code = x.kind === "shell" && x.exitCode != null && x.status !== "running" ? t.muted(` exit ${x.exitCode}`) : "";
    const time = t.muted(duration((x.endedAt ?? now) - x.startedAt));
    out.push(`  ${icon} ${t.accent(`${x.kind}·${x.id}`.padEnd(tagW))}  ${state}${code} ${time}  ${clip(x.description, descW)}`);
  }
  const running = sorted.filter((x) => x.status === "running").length;
  out.push("", t.muted(`  ${running} en marcha${running ? " · /stop <id> para pararla" : ""}`));
  return `${out.join("\n")}\n`;
}
