import { Box, Static, Text, useAnimation, useInput, usePaste, useWindowSize } from "ink";
import { useRef, useState, useSyncExternalStore } from "react";
import type { ApprovalAnswer } from "../core/loop.js";
import { duration } from "../ui/footer.js";
import { styledArg } from "../ui/lines.js";
import { type SlashCommand, highlightInput, menuLines, suggest } from "../ui/slash-menu.js";
import type { Theme } from "../ui/theme.js";
import { type LineState, PromptHistory, editLine, emptyLine, insert, setLine } from "./input.js";
import type { PendingApproval, PendingSelect, TuiModel, TuiSnapshot } from "./model.js";

export interface AppProps {
  model: TuiModel;
  commands: SlashCommand[];
  theme: Theme;
  /** Línea de estado bajo el input (modo, contexto, sesión). Se recalcula en cada render. */
  status: () => string;
  onSubmit: (line: string) => void;
  /** Ctrl+C o Esc con una tarea en curso. */
  onInterrupt: () => void;
  onExit: () => void;
}

const FRAMES = ["⠋", "⠙", "⠹", "⠸", "⠼", "⠴", "⠦", "⠧", "⠇", "⠏"];

/**
 * Opción A del diseño: lo terminado va a <Static> (scrollback del terminal, se escribe una vez)
 * y debajo una zona viva pequeña que Ink redibuja: texto en curso, tools y subagentes en marcha,
 * el permiso pendiente, el input y la línea de estado.
 */
export function App(props: AppProps) {
  const { model, theme: t } = props;
  const snap = useSyncExternalStore(model.subscribe, model.getSnapshot);
  return (
    <>
      <Static items={snap.history}>{(item) => <Text key={item.id}>{item.text}</Text>}</Static>
      {snap.closed ? null : <Box flexDirection="column">
        {snap.thinking ? <Thinking text={snap.thinking} theme={t} /> : null}
        {snap.partial ? <Text>{snap.partial}</Text> : null}
        <Activity snap={snap} theme={t} />
        <TaskList snap={snap} theme={t} />
        {snap.approval ? (
          <ApprovalPrompt key={snap.approval.req.call.id} pending={snap.approval} model={model} theme={t} onInterrupt={props.onInterrupt} />
        ) : snap.select ? (
          <SelectPrompt key={snap.select.req.title} pending={snap.select} model={model} theme={t} />
        ) : (
          <PromptInput {...props} busy={snap.busy} />
        )}
        {snap.queue.map((q, i) => (
          <Text key={i} dimColor>
            {"  "}en cola: {q.length > 80 ? `${q.slice(0, 77)}...` : q}
          </Text>
        ))}
        {snap.notice ? <Text>{t.warn(`  ${snap.notice}`)}</Text> : null}
      </Box>}
    </>
  );
}

/** Líneas de razonamiento que se ven como mucho: la zona viva no puede pasar de la altura de la ventana. */
const THINKING_LINES = 3;

/** El razonamiento del modelo mientras llega, atenuado: sus últimas líneas, recortadas al ancho. */
function Thinking({ text, theme: t }: { text: string; theme: Theme }) {
  const { columns } = useWindowSize();
  const width = Math.max(20, columns - 4);
  const lines = text
    .trimEnd()
    .split("\n")
    .flatMap((l) => (l.length <= width ? [l] : (l.match(new RegExp(`.{1,${width}}`, "g")) ?? [l])))
    .slice(-THINKING_LINES);
  return (
    <Box flexDirection="column">
      <Text>{t.muted("✻ razonando…")}</Text>
      {lines.map((l, i) => (
        <Text key={i} dimColor wrap="truncate-end">
          {"  "}
          {l}
        </Text>
      ))}
    </Box>
  );
}

/** Lo que está en marcha: tools y subagentes con spinner y tiempo, o "pensando" si solo se espera al modelo. */
function Activity({ snap, theme: t }: { snap: TuiSnapshot; theme: Theme }) {
  if (!snap.busy) return null;
  const waiting = snap.tools.length === 0 && snap.subagents.length === 0 && !snap.partial && !snap.thinking && !snap.approval;
  return (
    <Box flexDirection="column" marginTop={snap.tools.length || snap.subagents.length ? 1 : 0}>
      {snap.tools.map((x) => (
        <Running key={x.id} label={x.label} startedAt={x.startedAt} theme={t} />
      ))}
      {snap.subagents.map((s) => (
        <Box key={s.id} flexDirection="column">
          <Running label={s.header} startedAt={s.startedAt} theme={t} />
          {s.last ? <Text>{s.last}</Text> : null}
        </Box>
      ))}
      {waiting ? <Running label={t.muted(snap.state === "awaiting_model" ? "pensando…" : "trabajando…")} theme={t} /> : null}
    </Box>
  );
}

/** Las que se muestran como mucho: la zona viva no puede pasar de la altura de la ventana. */
const MAX_TASK_LINES = 4;

/** Tareas en segundo plano en marcha, con o sin turno en curso. Sin spinner: con el agente parado no hay que redibujar. */
function TaskList({ snap, theme: t }: { snap: TuiSnapshot; theme: Theme }) {
  if (!snap.tasks.length) return null;
  const shown = snap.tasks.slice(0, MAX_TASK_LINES);
  const more = snap.tasks.length - shown.length;
  return (
    <Box flexDirection="column" marginTop={1}>
      {shown.map((x) => (
        <Text key={x.id} wrap="truncate-end">
          {t.accent("◦")} {x.label}
        </Text>
      ))}
      {more > 0 ? <Text>{t.muted(`  +${more} más · /tasks`)}</Text> : null}
    </Box>
  );
}

function Running({ label, startedAt, theme: t }: { label: string; startedAt?: number; theme: Theme }) {
  const { frame } = useAnimation({ interval: 80 });
  const elapsed = startedAt === undefined ? "" : ` ${t.muted(duration(Math.floor((Date.now() - startedAt) / 1_000) * 1_000))}`;
  return (
    <Text>
      {t.accent(FRAMES[frame % FRAMES.length]!)} {label}
      {elapsed}
    </Text>
  );
}

function PromptInput({ commands, theme: t, status, onSubmit, onInterrupt, onExit, model, busy }: AppProps & { busy: boolean }) {
  const [line, setLineState] = useState<LineState>(emptyLine);
  const [selected, setSelected] = useState(0);
  const [dismissedFor, setDismissedFor] = useState<string | null>(null);
  const history = useRef(new PromptHistory());
  const lastCtrlC = useRef(0);
  const menuKey = useRef("");
  const { columns, rows } = useWindowSize();
  // El menú usa la altura que haya, sin pasar de 16 opciones: con la terminal alta, el menú de / cabe entero.
  const menuMax = Math.max(4, Math.min(16, rows - 16));

  const menu = dismissedFor === line.value ? null : suggest(line.value, commands);
  const key = menu ? `${menu.hint}|${menu.items.map((i) => i.label).join()}` : "";
  if (key !== menuKey.current) {
    menuKey.current = key;
    if (selected !== 0) setSelected(0);
  }
  const items = menu?.items ?? [];
  const sel = items[selected];

  const set = (s: LineState) => {
    setLineState(s);
    if (dismissedFor !== null && s.value !== dismissedFor) setDismissedFor(null);
    model.setNotice(null);
    model.setDrafting(s.value !== "");
  };

  usePaste((text) => set(insert(line, text)));

  useInput((input, k) => {
    if (k.ctrl && input === "c") {
      if (busy) return onInterrupt();
      if (line.value) return set(emptyLine);
      // Dos veces seguidas para salir: un Ctrl+C de más al interrumpir no cierra la sesión.
      const now = Date.now();
      if (now - lastCtrlC.current < 2_000) return onExit();
      lastCtrlC.current = now;
      return model.setNotice("Ctrl+C otra vez para salir");
    }
    if (k.ctrl && input === "d" && !line.value) return onExit();
    if (k.escape) {
      if (menu && (items.length || menu.hint)) return setDismissedFor(line.value);
      if (busy) return onInterrupt();
      return;
    }
    if (k.upArrow || k.downArrow) {
      if (items.length) return setSelected((selected + (k.upArrow ? items.length - 1 : 1)) % items.length);
      const h = k.upArrow ? history.current.prev(line.value) : history.current.next();
      if (h !== null) set(setLine(h));
      return;
    }
    if (k.tab) {
      if (sel) set(setLine(sel.more ? `${sel.line} ` : sel.line));
      return;
    }
    if (k.return) {
      // Con la palabra en curso vacía ("/models ") se envía tal cual: no se impone una sugerencia.
      const value = (sel && menu?.current && line.value !== sel.line ? sel.line : line.value).trim();
      if (!value) return;
      history.current.push(value);
      set(emptyLine);
      return onSubmit(value);
    }
    const next = editLine(line, input, k);
    if (next) set(next);
  });

  const width = Math.max(20, columns - 1);
  const placeholder = busy ? "escribe para encolar un mensaje · Esc interrumpe" : "escribe un mensaje · / comandos";
  return (
    <Box flexDirection="column" marginTop={1}>
      <Box borderStyle="round" borderDimColor paddingX={1}>
        <Text>
          {t.accent("❯")} <LineView line={line} commands={commands} theme={t} placeholder={placeholder} />
        </Text>
      </Box>
      {menu
        ? menuLines(menu, selected, width, { selected: t.selected, dim: t.muted, hint: t.accent }, menuMax).map((l, i) => <Text key={i}>{l}</Text>)
        : null}
      <Box justifyContent="space-between" paddingX={1}>
        <Text wrap="truncate-end">{status()}</Text>
        {/* La pista no se encoge: si no cabe todo, se recorta la línea de estado, nunca salta de línea. */}
        <Box flexShrink={0} marginLeft={1}>
          <Text dimColor>{busy ? "Esc/Ctrl+C interrumpe" : "Ctrl+C dos veces sale"}</Text>
        </Box>
      </Box>
    </Box>
  );
}

/** La línea con un cursor dibujado (Ink oculta el del terminal) y el resaltado de los slash commands. */
function LineView({ line, commands, theme: t, placeholder }: { line: LineState; commands: SlashCommand[]; theme: Theme; placeholder: string }) {
  const { value, cursor } = line;
  if (!value)
    return (
      <Text>
        <Text inverse> </Text>
        <Text dimColor>{placeholder}</Text>
      </Text>
    );
  if (cursor === value.length)
    return (
      <Text>
        {highlightInput(value, commands, t)}
        <Text inverse> </Text>
      </Text>
    );
  const at = value[cursor]!;
  return (
    <Text>
      {value.slice(0, cursor)}
      <Text inverse>{at === "\n" ? " " : at}</Text>
      {at === "\n" ? "\n" : ""}
      {value.slice(cursor + 1)}
    </Text>
  );
}

interface Choice {
  label: string;
  key: string;
  answer: ApprovalAnswer | "explain";
}

/** Permiso pendiente: ↑/↓ y Enter, o la tecla de cada opción. "No" con motivo abre un campo de texto. */
function ApprovalPrompt({ pending, model, theme: t, onInterrupt }: { pending: PendingApproval; model: TuiModel; theme: Theme; onInterrupt: () => void }) {
  const { call, reason, suggestedRule, agent } = pending.req;
  const choices: Choice[] = [
    { label: `${t.ok("Sí")}, esta vez`, key: "y", answer: { kind: "allow_once" } },
    ...(suggestedRule ? [{ label: `Siempre: ${t.code(suggestedRule)}`, key: "a", answer: { kind: "allow_always", rule: suggestedRule } } as Choice] : []),
    { label: `${t.error("No")}`, key: "n", answer: { kind: "deny" } },
    { label: `${t.error("No")}, y explicar por qué…`, key: "e", answer: "explain" },
  ];
  const [selected, setSelected] = useState(0);
  const [feedback, setFeedback] = useState<LineState | null>(null);

  const who = agent ? `${t.accent(`${agent.type}·${agent.id}`)} ${t.muted("pide")} ` : "";
  const head = `${t.warn("?")} ${who}${t.tool(call.name)} ${styledArg(call.input, t)}`;
  const answer = (a: ApprovalAnswer) => {
    const verdict =
      a.kind === "allow_once"
        ? t.ok("sí")
        : a.kind === "allow_always"
          ? `${t.ok("siempre")} ${t.code(a.rule)}`
          : `${t.error("no")}${a.kind === "deny" && a.feedback ? t.muted(` · ${a.feedback}`) : ""}`;
    model.answerApproval(a, `${head} ${t.muted("→")} ${verdict}`);
  };
  const choose = (c: Choice) => (c.answer === "explain" ? setFeedback(emptyLine) : answer(c.answer));

  usePaste((text) => feedback && setFeedback(insert(feedback, text)), { isActive: feedback !== null });

  useInput((input, k) => {
    if (k.ctrl && input === "c") {
      answer({ kind: "deny" });
      return onInterrupt();
    }
    if (feedback) {
      if (k.escape) return setFeedback(null);
      if (k.return) return answer({ kind: "deny", ...(feedback.value.trim() ? { feedback: feedback.value.trim() } : {}) });
      const next = editLine(feedback, input, k);
      if (next) setFeedback(next);
      return;
    }
    if (k.upArrow || k.downArrow) return setSelected((selected + (k.upArrow ? choices.length - 1 : 1)) % choices.length);
    if (k.return) return choose(choices[selected]!);
    if (k.escape) return answer({ kind: "deny" });
    const byKey = choices.find((c) => c.key === input.toLowerCase() || (c.key === "y" && input.toLowerCase() === "s"));
    if (byKey) choose(byKey);
  });

  return (
    <Box flexDirection="column" borderStyle="round" borderColor="yellow" paddingX={1} marginTop={1}>
      <Text>{head}</Text>
      <Text>{t.muted(`  ${reason}`)}</Text>
      {feedback ? (
        <Text>
          {t.error("✗")} motivo: <LineView line={feedback} commands={[]} theme={t} placeholder="por qué no (Enter envía, Esc vuelve)" />
        </Text>
      ) : (
        choices.map((c, i) => (
          <Text key={c.key}>
            {i === selected ? t.accent("› ") : "  "}
            {c.label} {t.muted(`[${c.key}]`)}
          </Text>
        ))
      )}
    </Box>
  );
}

const SELECT_ROWS = 8;

/** Lista de un comando: ↑/↓ o el número y Enter; Esc cancela. Empieza en la opción actual. */
function SelectPrompt({ pending, model, theme: t }: { pending: PendingSelect; model: TuiModel; theme: Theme }) {
  const { title, hint, options, current } = pending.req;
  const [selected, setSelected] = useState(() => Math.max(0, options.findIndex((o) => o.value === current)));
  const { columns } = useWindowSize();

  useInput((input, k) => {
    if (k.escape || (k.ctrl && input === "c")) return model.answerSelect(null);
    if (k.upArrow || k.downArrow) return setSelected((selected + (k.upArrow ? options.length - 1 : 1)) % options.length);
    if (k.return) return model.answerSelect(options[selected]?.value ?? null);
    const n = Number(input);
    if (Number.isInteger(n) && n >= 1 && n <= Math.min(9, options.length)) model.answerSelect(options[n - 1]!.value);
  });

  // Ventana de SELECT_ROWS filas que sigue a la selección.
  const start = Math.min(Math.max(0, selected - Math.floor(SELECT_ROWS / 2)), Math.max(0, options.length - SELECT_ROWS));
  const shown = options.slice(start, start + SELECT_ROWS);
  const labelW = Math.max(...shown.map((o) => o.label.length + (o.value === current ? 2 : 0)));
  const numW = String(options.length).length + 1;
  const below = options.length - start - shown.length;
  return (
    <Box flexDirection="column" borderStyle="round" borderDimColor paddingX={1} marginTop={1}>
      <Text>{t.bold(title)}</Text>
      {hint ? <Text>{t.muted(hint)}</Text> : null}
      <Text> </Text>
      {shown.map((o, j) => {
        const i = start + j;
        const mark = (j === 0 && start > 0 ? "↑" : j === shown.length - 1 && below > 0 ? "↓" : " ");
        const label = `${o.label}${o.value === current ? " ✔" : ""}`.padEnd(labelW);
        const row = `${`${i + 1}.`.padEnd(numW)} ${label}  ${o.description ?? ""}`;
        return (
          <Text key={o.value} wrap="truncate-end">
            {i === selected ? t.accent("❯") : t.muted(mark)} {i === selected ? t.selected(row) : `${row.slice(0, numW + 1)}${o.value === current ? t.ok(label) : label}  ${t.muted(o.description ?? "")}`}
          </Text>
        );
      })}
      {below > 0 ? <Text>{t.muted(`     … +${below} más`)}</Text> : null}
      <Text> </Text>
      <Text wrap="truncate-end">{t.muted(columns > 40 ? "↑/↓ mueve · Enter elige · Esc cancela" : "Enter elige · Esc cancela")}</Text>
    </Box>
  );
}
