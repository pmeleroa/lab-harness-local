import { render } from "ink";
import { type BackgroundTasks, type TaskNotification, notificationBlocks } from "../core/background.js";
import type { RunResult } from "../core/loop.js";
import type { Block } from "../providers/canonical.js";
import type { Commands, ReplContext } from "../repl/commands.js";
import { taskNotificationLine } from "../ui/lines.js";
import type { Theme } from "../ui/theme.js";
import { App } from "./app.js";
import type { TuiModel } from "./model.js";

export interface TuiOptions {
  model: TuiModel;
  commands: Commands;
  ctx: ReplContext;
  theme: Theme;
  status: () => string;
  /** Lanza una tarea del agente y espera a que termine. */
  run: (prompt: string | Block[]) => Promise<RunResult>;
  /** Aborta la tarea en curso, si la hay. */
  interrupt: () => void;
  /** Tareas en segundo plano: un aviso con el agente parado y el input vacío lanza un turno. */
  tasks?: Pick<BackgroundTasks, "wakeups" | "drain" | "onNotify">;
}

/**
 * Cola de turnos de la TUI, sin Ink (los tests la usan directamente). Las líneas se procesan de una en una: lo que
 * se envía con una tarea en marcha queda en cola y se ejecuta al terminar, en orden. Un aviso de tarea en segundo
 * plano lanza un turno solo si no hay nada en marcha ni texto a medias; si no, lo recoge el loop en la siguiente
 * llamada al modelo (junto a tu mensaje, o detrás de los tool_result del turno en curso).
 */
export function createTurnRunner(o: Omit<TuiOptions, "status">, onExit: () => void) {
  const { model, commands, ctx, theme: t } = o;
  let closed = false;

  const runPrompt = async (prompt: string | Block[]) => {
    const r = await o.run(prompt);
    if (r.error) model.print(t.error(`error: ${r.error}`));
    else if (r.reason === "aborted") model.print(t.warn("[interrumpido]"));
    else if (r.reason !== "end_turn") model.print(t.warn(`[${r.reason}]`));
  };

  const work = async (first: string | TaskNotification[]) => {
    model.setBusy(true);
    try {
      if (typeof first !== "string") {
        for (const n of first) model.print(`\n${taskNotificationLine(n, t)}`);
        await runPrompt(notificationBlocks(first));
      }
      for (let line = typeof first === "string" ? first : model.dequeue(); line !== undefined; line = model.dequeue()) {
        model.print(`\n${t.accent("❯")} ${line}`);
        const action = await commands.handle(line, ctx);
        if (action.kind === "exit") return onExit();
        if (action.kind !== "run") continue;
        await runPrompt(action.prompt);
      }
    } catch (e) {
      model.print(t.error(`error: ${e instanceof Error ? e.message : String(e)}`));
    } finally {
      commands.refreshSessions();
      model.setBusy(false);
      autoTurn();
    }
  };

  /** Un turno con los avisos pendientes, si el agente está parado y no estás escribiendo. */
  const autoTurn = () => {
    if (closed || !o.tasks?.wakeups || model.getSnapshot().busy || model.drafting) return;
    void work(o.tasks.drain());
  };

  const offNotify = o.tasks?.onNotify(autoTurn);
  // Diferido: al enviar, el input se vacía justo antes de onSubmit, y el aviso debe ir con ese mensaje.
  model.onDraftCleared = () => setImmediate(autoTurn);

  return {
    onSubmit: (line: string) => {
      if (model.getSnapshot().busy) model.enqueue(line);
      else void work(line);
    },
    close: () => {
      closed = true;
      offNotify?.();
      model.onDraftCleared = undefined;
    },
  };
}

/** REPL sobre Ink. Resuelve al salir. */
export async function runTui(o: TuiOptions): Promise<void> {
  const { model, commands, theme: t } = o;
  let exit!: () => void;
  const done = new Promise<void>((resolve) => (exit = resolve));
  const turns = createTurnRunner(o, () => exit());
  const onSubmit = turns.onSubmit;

  commands.refreshSessions();
  const app = render(
    <App
      model={model}
      commands={commands.list}
      theme={t}
      status={o.status}
      onSubmit={onSubmit}
      onInterrupt={o.interrupt}
      onExit={exit}
    />,
    { exitOnCtrlC: false, stdout: process.stdout },
  );
  await done;
  turns.close();
  o.interrupt();
  model.close();
  await app.waitUntilRenderFlush();
  app.unmount();
  await app.waitUntilExit();
}
