import type { AgentEvent, AgentState } from "../core/events.js";
import type { ApprovalAnswer, ApprovalRequest } from "../core/loop.js";
import type { SelectRequest } from "../repl/commands.js";
import { MarkdownStream } from "../ui/markdown.js";
import {
  contextLine,
  blockedCallLines,
  reasonLine,
  subagentEndLine,
  subagentEventLine,
  backgroundSubagentLine,
  subagentHeader,
  toolHeader,
  toolResultLine,
} from "../ui/lines.js";
import type { Theme } from "../ui/theme.js";

/** Un bloque ya terminado: se escribe una vez en el scrollback (<Static>) y no vuelve a cambiar. */
export interface HistoryItem {
  id: number;
  text: string;
}

export interface RunningTool {
  id: string;
  label: string;
  startedAt: number;
}

export interface RunningSubagent {
  id: string;
  type: string;
  header: string;
  startedAt: number;
  /** Líneas que irán al historial al terminar, bajo la cabecera. */
  lines: string[];
  /** La última tool que ha lanzado, para la zona viva. */
  last: string | null;
}

/** Una tarea en segundo plano en marcha. Vive más allá del run que la lanzó: run_end no la quita. */
export interface RunningTask {
  id: string;
  label: string;
  startedAt: number;
}

export interface PendingApproval {
  req: ApprovalRequest;
  resolve: (a: ApprovalAnswer) => void;
}

export interface PendingSelect {
  req: SelectRequest;
  resolve: (value: string | null) => void;
}

/** Lo que pinta la TUI. Cada cambio produce un objeto nuevo (useSyncExternalStore compara por referencia). */
export interface TuiSnapshot {
  history: HistoryItem[];
  /** Línea de la respuesta que aún no ha terminado: lo único del texto que se redibuja. */
  partial: string;
  /** Razonamiento del turno en curso, mientras llega. Al acabar deja una línea en el historial. */
  thinking: string;
  tools: RunningTool[];
  subagents: RunningSubagent[];
  tasks: RunningTask[];
  state: AgentState;
  busy: boolean;
  approval: PendingApproval | null;
  /** Lista abierta por un comando (p.ej. /model), a la espera de una elección. */
  select: PendingSelect | null;
  queue: string[];
  /** Aviso efímero bajo el input (p.ej. "Ctrl+C otra vez para salir"). */
  notice: string | null;
  /** Saliendo: la zona viva desaparece y en el terminal solo queda el historial. */
  closed: boolean;
}

export interface TuiModelDeps {
  theme: Theme;
  /** Pie de la tarea en run_end (formatFooter); null para no mostrar nada. */
  footer?: (e: AgentEvent) => string | null;
  now?: () => number;
}

/**
 * Estado de la TUI a partir de los eventos del agente. No sabe nada de Ink: la vista se
 * suscribe y pinta el snapshot, y los tests le pasan eventos y miran el resultado.
 *
 * Lo que termina pasa al historial; lo que está en marcha (la línea de texto en curso, las
 * tools, los subagentes, el permiso pendiente) vive aparte y la vista lo redibuja.
 */
export class TuiModel {
  private snap: TuiSnapshot = {
    history: [],
    partial: "",
    thinking: "",
    tools: [],
    subagents: [],
    tasks: [],
    state: "idle",
    busy: false,
    approval: null,
    select: null,
    queue: [],
    notice: null,
    closed: false,
  };
  private listeners = new Set<() => void>();
  private nextId = 0;
  private _drafting = false;
  private md: MarkdownStream;
  private now: () => number;

  constructor(private deps: TuiModelDeps) {
    this.md = new MarkdownStream(deps.theme);
    this.now = deps.now ?? Date.now;
  }

  subscribe = (l: () => void): (() => void) => {
    this.listeners.add(l);
    return () => this.listeners.delete(l);
  };

  getSnapshot = (): TuiSnapshot => this.snap;

  /** Añade texto ya formateado al historial. Un salto final sobra: cada bloque ya ocupa sus líneas. */
  print(text: string): void {
    const t = text.endsWith("\n") ? text.slice(0, -1) : text;
    this.update({ history: [...this.snap.history, ...this.items(t)] });
  }

  setBusy(busy: boolean): void {
    this.update({ busy });
  }

  close(): void {
    this.update({ closed: true, notice: null });
  }

  /** Si hay texto a medias en el input: un aviso de tarea no lanza turno mientras escribes (irá con tu mensaje). */
  get drafting(): boolean {
    return this._drafting;
  }

  /** La vista lo llama al cambiar el input. Al quedar vacío, `onDraftCleared` (lo usa el turno automático). */
  setDrafting(d: boolean): void {
    if (d === this._drafting) return;
    this._drafting = d;
    if (!d) this.onDraftCleared?.();
  }

  onDraftCleared: (() => void) | undefined;

  setNotice(notice: string | null): void {
    if (notice !== this.snap.notice) this.update({ notice });
  }

  enqueue(line: string): void {
    this.update({ queue: [...this.snap.queue, line] });
  }

  dequeue(): string | undefined {
    const [next, ...rest] = this.snap.queue;
    if (next !== undefined) this.update({ queue: rest });
    return next;
  }

  /** El Approver de la TUI: deja la petición pendiente hasta que la vista la conteste. */
  requestApproval = (req: ApprovalRequest): Promise<ApprovalAnswer> =>
    new Promise((resolve) => {
      this.commitPartial();
      this.update({ approval: { req, resolve } });
    });

  answerApproval(a: ApprovalAnswer, summary?: string): void {
    const pending = this.snap.approval;
    if (!pending) return;
    const history = summary ? [...this.snap.history, ...this.items(summary)] : this.snap.history;
    this.update({ approval: null, history });
    pending.resolve(a);
  }

  /** El selector de los comandos: queda abierto hasta que la vista elige o cancela. */
  requestSelect = (req: SelectRequest): Promise<string | null> =>
    new Promise((resolve) => this.update({ select: { req, resolve } }));

  answerSelect(value: string | null): void {
    const pending = this.snap.select;
    if (!pending) return;
    this.update({ select: null });
    pending.resolve(value);
  }

  onEvent = (e: AgentEvent): void => {
    const t = this.deps.theme;
    // Las tareas no son salida del turno: no cierran el texto en curso ni dejan nada en el historial.
    if (e.t === "task_start") {
      const label = `${t.muted(`${e.kind}·${e.id}`)} ${e.description}`;
      return this.update({ tasks: [...this.snap.tasks, { id: e.id, label, startedAt: this.now() }] });
    }
    if (e.t === "task_end") return this.update({ tasks: this.snap.tasks.filter((x) => x.id !== e.id) });
    // Un subagente en segundo plano ya sale en la lista de tareas, y su resultado llega como aviso: nada más que pintar.
    if (e.agent?.background || ((e.t === "subagent_start" || e.t === "subagent_end") && e.background)) {
      this.deps.footer?.(e); // el medidor de consumo sí lo cuenta
      if (e.t === "subagent_start" && !e.agent) this.print(`\n${backgroundSubagentLine(e, this.deps.theme)}`);
      return;
    }
    const add: string[] = [];
    let { tools, subagents, partial, state, thinking } = this.snap;

    // El razonamiento del principal se enseña mientras llega; con lo siguiente del turno, queda una línea con su tamaño.
    if (!e.agent && e.t === "thinking_delta") return this.update({ thinking: thinking + e.text });
    if (thinking && !e.agent && e.t !== "state") {
      add.push(t.muted(`✻ razonamiento · ~${Math.ceil(thinking.length / 4)} tokens`));
      thinking = "";
    }

    if (e.agent) {
      const ref = e.agent;
      const line = subagentEventLine({ ...e, agent: ref }, t);
      if (line)
        subagents = subagents.map((s) =>
          s.id === ref.id ? { ...s, lines: [...s.lines, line], last: e.t === "tool_start" ? line : s.last } : s,
        );
    } else if (e.t === "text_delta") {
      partial += this.md.push(e.text);
      const nl = partial.lastIndexOf("\n");
      if (nl >= 0) {
        add.push(partial.slice(0, nl));
        partial = partial.slice(nl + 1);
      }
    } else if (e.t !== "thinking_delta" && e.t !== "turn_end") {
      // Antes de cualquier otra salida, la respuesta en curso se cierra y pasa al historial.
      if (e.t !== "state") {
        partial += this.md.flush(e.t === "run_end");
        if (partial) add.push(partial);
        partial = "";
      }
      switch (e.t) {
        case "state":
          state = e.state;
          break;
        case "tool_start": {
          const label = toolHeader(e.call, t);
          if (label) tools = [...tools, { id: e.call.id, label, startedAt: this.now() }];
          break;
        }
        case "tool_end": {
          const header = tools.find((x) => x.id === e.call.id)?.label ?? toolHeader(e.call, t);
          tools = tools.filter((x) => x.id !== e.call.id);
          const result = toolResultLine(e.call, e.result, e.durationMs, t);
          const block = [header, result].filter((x): x is string => !!x);
          if (block.length) add.push(`\n${block.join("\n")}`);
          break;
        }
        case "subagent_start":
          subagents = [
            ...subagents,
            { id: e.id, type: e.type, header: subagentHeader(e, t), startedAt: this.now(), lines: [], last: null },
          ];
          break;
        case "subagent_end": {
          const s = subagents.find((x) => x.id === e.id);
          subagents = subagents.filter((x) => x.id !== e.id);
          add.push(`\n${[s?.header ?? subagentHeader({ ...e, description: "" }, t), ...(s?.lines ?? []), subagentEndLine(e, t)].join("\n")}`);
          break;
        }
        case "permission_decision":
          // La pregunta contestada ya está en el historial; una regla, el modo o nadie que conteste, no.
          if (e.decision === "deny" && e.source !== "user") add.push(`\n${blockedCallLines(e.call, `denegado: ${reasonLine(e.reason)}`, t)}`);
          break;
        case "hook_blocked":
          add.push(`\n${blockedCallLines(e.call, `bloqueado por un hook: ${reasonLine(e.message)}`, t)}`);
          break;
        case "warning":
          add.push(t.warn(`! ${e.message}`));
          break;
        case "context":
          add.push(contextLine(e, t));
          break;
        case "run_end":
          // Lo que quedara en marcha (abortado a mitad) no va a terminar: fuera de la zona viva.
          tools = [];
          subagents = [];
          break;
      }
    }

    const footer = this.deps.footer?.(e);
    if (footer) add.push(`\n${footer.endsWith("\n") ? footer.slice(0, -1) : footer}`);
    const history = add.length ? [...this.snap.history, ...add.flatMap((a) => this.items(a))] : this.snap.history;
    this.update({ history, tools, subagents, partial, state, thinking });
  };

  private commitPartial(): void {
    const rest = this.snap.partial + this.md.flush();
    if (rest) this.update({ partial: "", history: [...this.snap.history, ...this.items(rest)] });
  }

  /** Un texto vacío es una línea en blanco: Ink no da altura a un <Text> vacío. */
  private items(text: string): HistoryItem[] {
    return [{ id: this.nextId++, text: text === "" ? " " : text }];
  }

  private update(patch: Partial<TuiSnapshot>): void {
    this.snap = { ...this.snap, ...patch };
    for (const l of this.listeners) l();
  }
}
