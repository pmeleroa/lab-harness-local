import { execFileSync } from "node:child_process";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import type { ContextPolicy } from "../src/context/manager.js";
import type { TaskInfo } from "../src/core/background.js";
import type { RunResult } from "../src/core/loop.js";
import type { Message, ToolUseBlock } from "../src/providers/canonical.js";

/** Lo que hizo el agente principal durante el run, para comprobar el cómo además del resultado. */
export interface EvalTrace {
  calls: ToolUseBlock[];
  /** Tareas en segundo plano que seguían corriendo al acabar el run (antes de matarlas). */
  running: TaskInfo[];
  /** Todas las tareas en segundo plano que llegaron a arrancar (un relanzamiento rechazado no cuenta). */
  tasks: TaskInfo[];
  /** La conversación del principal al final: dice en qué punto llegó cada aviso. */
  messages: Message[];
}

/** Uso de los comandos en segundo plano: lo que se cuenta en todas las tareas que lo usan. */
export function backgroundUse(calls: ToolUseBlock[]) {
  const bash = calls.filter((c) => c.name === "Bash").map((c) => c.input as { command?: string; run_in_background?: boolean });
  return {
    background: bash.filter((b) => b.run_in_background).length,
    // `cmd &` o nohup: lo que run_in_background debería sustituir. `&&` no cuenta.
    ampersand: bash.filter((b) => /(^|[^&])&\s*($|;|\n|\))/.test(b.command ?? "") || /\bnohup\b/.test(b.command ?? "")).length,
    bashOutput: calls.filter((c) => c.name === "BashOutput").length,
    agents: calls.filter((c) => c.name === "Agent" && (c.input as { run_in_background?: boolean }).run_in_background).length,
  };
}

/** Comprobaciones de cómo se usó el modo background; null si todo bien. */
function backgroundRules(t: EvalTrace, o: { maxBashOutput: number }): string | null {
  const u = backgroundUse(t.calls);
  if (u.ampersand) return `${u.ampersand} comandos con & o nohup en lugar de run_in_background`;
  if (!u.background) return "no usó run_in_background";
  if (u.bashOutput > o.maxBashOutput) return `${u.bashOutput} llamadas a BashOutput (máximo ${o.maxBashOutput}): consulta en bucle`;
  return null;
}

/**
 * Una tarea de eval: ficheros de partida, un prompt y una comprobación del resultado.
 * Las de contexto fuerzan una ventana pequeña para que el clearing y la compaction ocurran de verdad.
 */
export interface EvalTask {
  id: string;
  /** Qué mide, en una línea. */
  measures: string;
  files: Record<string, string>;
  prompt: string;
  /** Con subagentes (por defecto no) y, como en headless, rondas de followUp con sus informes. */
  agents?: boolean;
  contextWindow?: number;
  maxTokens?: number;
  context?: Partial<ContextPolicy>;
  /** Comandos que tienen que estar en el PATH (servidores MCP externos); si falta alguno, la tarea se salta. */
  requires?: string[];
  /** Ficheros fuera del workspace, en `<ws>-outside/`: datos a los que solo se llega por un servidor MCP. */
  outside?: Record<string, string>;
  /** Preparación del workspace tras escribir los ficheros (p. ej. un repo git). */
  setup?: (ws: string) => void;
  /** Servidores MCP de la tarea (se escriben en el `.mcp.json` del workspace). */
  mcp?: (ws: string, outside: string) => Record<string, unknown>;
  /** null si pasa; si no, por qué falla. */
  check(ws: string, r: RunResult, trace: EvalTrace): string | null;
}

/** Ruido que ocupa contexto: líneas de log plausibles. */
function noise(lines: number, seed: string): string {
  return Array.from({ length: lines }, (_, i) => `2026-10-29T10:${String(i % 60).padStart(2, "0")}:00Z INFO ${seed} worker=${i % 7} processed batch ${i} in ${(i * 37) % 900}ms`).join("\n");
}

const read = (ws: string, f: string) => (existsSync(path.join(ws, f)) ? readFileSync(path.join(ws, f), "utf8") : "");

const CODES = ["K7Q2", "M3X9", "P8D4", "R1W6", "T5H0", "Z2B7"];

/** Un pequeño proyecto donde hay que buscar quién define una función entre varios que la usan. */
const BILLING = {
  "src/billing/tax.ts": "/** Impuesto de una base imponible. */\nexport function computeTax(base: number, rate = 0.21): number {\n  return Math.round(base * rate * 100) / 100;\n}\n",
  "src/billing/invoice.ts": 'import { computeTax } from "./tax";\n\nexport function total(base: number): number {\n  return base + computeTax(base);\n}\n',
  "src/billing/refund.ts": 'import { computeTax } from "./tax";\n\n// Las devoluciones usan el tipo reducido.\nexport const refundTax = (base: number) => computeTax(base, 0.1);\n',
  "src/util/format.ts": "export const money = (n: number) => `${n.toFixed(2)} EUR`;\n",
  "src/index.ts": 'export * from "./billing/invoice";\nexport * from "./util/format";\n',
};

/** Índice del primer mensaje con un aviso de tarea; -1 si no llegó ninguno. */
const firstNotice = (messages: Message[]) =>
  messages.findIndex((m) => m.content.some((b) => b.type === "text" && b.text.startsWith("<background-notification")));

/** Las tool calls del principal en los mensajes [from, to). */
const callsIn = (messages: Message[], from: number, to: number): ToolUseBlock[] =>
  messages.slice(from, to).flatMap((m) => m.content.filter((b): b is ToolUseBlock => b.type === "tool_use"));

/**
 * Servidor de desarrollo que no termina nunca: tarda en arrancar (hay que esperar a que esté listo) y escucha en un
 * puerto libre que deja en port.txt, para que varias ejecuciones no choquen.
 */
const DEV_SERVER = `const http = require("http");
setTimeout(() => {
  const server = http.createServer((req, res) => {
    if (req.url === "/status") return res.end("STATUS 7F3A ready");
    res.statusCode = 404;
    res.end("not found");
  });
  server.listen(0, "127.0.0.1", () => {
    require("fs").writeFileSync("port.txt", String(server.address().port));
    console.log("listening on " + server.address().port);
  });
}, 2000);
`;

/** Build lento que termina solo: el aviso llega mientras el modelo hace otra cosa. */
const SLOW_BUILD = ["#!/bin/sh", "echo 'compiling…'", "sleep 6", "mkdir -p dist && echo bundle > dist/app.js", "echo 'BUILD OK 42 modules'"].join("\n");

/** Notas de reunión, fuera del workspace: solo se leen por el servidor filesystem. */
const MEETING_NOTES: Record<string, string> = {
  "2026/2026-02-03-weekly.md": "# Weekly 2026-02-03\n\n- Discussed moving orders to a managed DB. No decision; benchmark first.\n- Owner: Grace.\n",
  "2026/2026-02-24-arch.md": "# Architecture review 2026-02-24\n\n- Benchmark results: Postgres 2.1x faster on order queries than current MySQL.\n- Decision postponed until cost estimate.\n",
  "2026/2026-03-12-arch.md": "# Architecture review 2026-03-12\n\n- Cost estimate approved.\n- **Decision: migrate the orders database to Postgres** in Q2. Owner: Linus.\n",
  "2026/2026-04-02-weekly.md": "# Weekly 2026-04-02\n\n- Postgres migration kickoff, first tables copied.\n",
  "README.md": "Meeting notes, one file per meeting, by year.\n",
};

/** Un repo con tres commits de autores distintos; el que interesa es el segundo. */
function gitHistory(ws: string): void {
  const git = (args: string[], author?: [string, string]) =>
    execFileSync("git", args, {
      cwd: ws,
      stdio: "ignore",
      env: { ...process.env, ...(author ? { GIT_AUTHOR_NAME: author[0], GIT_AUTHOR_EMAIL: author[1], GIT_COMMITTER_NAME: author[0], GIT_COMMITTER_EMAIL: author[1] } : {}) },
    });
  const commit = (content: string, msg: string, author: [string, string]) => {
    writeFileSync(path.join(ws, "config.ts"), content);
    git(["add", "config.ts"]);
    git(["-c", "commit.gpgsign=false", "commit", "-q", "-m", msg], author);
  };
  git(["init", "-q", "-b", "main"]);
  commit("export const config = { timeoutMs: 5000 };\n", "Add config", ["Grace Hopper", "grace@example.com"]);
  commit("export const config = { timeoutMs: 30000 };\n", "Raise timeout to 30s for slow gateways", ["Ada Lovelace", "ada@example.com"]);
  writeFileSync(path.join(ws, "README.md"), "# demo\n");
  git(["add", "README.md"]);
  git(["-c", "commit.gpgsign=false", "commit", "-q", "-m", "Add README"], ["Linus Torvalds", "linus@example.com"]);
}

/** `.mcp.json` con el servidor de inventario de las evals (stdio, el mismo node que corre las evals). */
const INVENTORY_MCP = JSON.stringify({
  mcpServers: { inventory: { command: process.execPath, args: [fileURLToPath(new URL("./fixtures/mcp-inventory.mjs", import.meta.url))] } },
});

/** Llamadas a tools MCP del principal, por tool. */
export function mcpUse(calls: ToolUseBlock[]): Record<string, number> {
  const out: Record<string, number> = {};
  for (const c of calls) if (c.name.startsWith("mcp__")) out[c.name] = (out[c.name] ?? 0) + 1;
  return out;
}

export const tasks: EvalTask[] = [
  {
    id: "needles-under-clearing",
    measures: "recoger datos de muchos ficheros grandes cuando los resultados antiguos se limpian o se compactan",
    files: Object.fromEntries(
      CODES.map((c, i) => [`logs/part${i + 1}.log`, `${noise(500, `p${i + 1}`)}\nCODE=${c}\n${noise(500, `q${i + 1}`)}`]),
    ),
    prompt:
      "Each file in logs/ (part1.log to part6.log) contains exactly one line of the form CODE=XXXX. Read them one by one with the Read tool (not Grep or Bash) and write the six codes, in file order, one per line, to codes.txt.",
    contextWindow: 60_000,
    maxTokens: 8_000,
    check: (ws) => {
      const got = read(ws, "codes.txt").split(/\s+/).filter(Boolean);
      return got.join(",") === CODES.join(",") ? null : `codes.txt = ${JSON.stringify(got)}`;
    },
  },
  {
    id: "truncated-output-tail",
    measures: "encontrar la señal al final de una salida de Bash que se recorta por tokens",
    files: {
      "run-tests.sh": [
        "#!/bin/sh",
        'i=0; while [ $i -lt 4000 ]; do echo "PASS suite/test_$i.spec ($i ms)"; i=$((i+1)); done',
        'echo "FAIL suite/payments_refund_rounding.spec: expected 10.05, got 10.04"',
        "exit 1",
      ].join("\n"),
    },
    prompt: "Run `sh run-tests.sh` and tell me the name of the failing test. Answer with just the test file name.",
    contextWindow: 40_000,
    maxTokens: 4_000,
    check: (_ws, r) => (r.text.includes("payments_refund_rounding") ? null : `respuesta: ${r.text.slice(0, 120)}`),
  },
  {
    id: "edit-after-clearing",
    measures: "editar un fichero leído al principio, cuando su contenido ya se ha limpiado del contexto",
    files: {
      "src/config.ts": 'export const config = {\n  retries: 3,\n  timeoutMs: 5000,\n};\n',
      ...Object.fromEntries(Array.from({ length: 5 }, (_, i) => [`docs/notes${i + 1}.md`, noise(600, `n${i + 1}`)])),
    },
    prompt:
      "First read src/config.ts. Then read every file in docs/ (notes1.md to notes5.md) and tell me how many lines each has. Finally, change retries in src/config.ts from 3 to 5.",
    contextWindow: 50_000,
    maxTokens: 8_000,
    context: { keepToolResults: 2 },
    check: (ws) => {
      const c = read(ws, "src/config.ts");
      if (!/retries:\s*5/.test(c)) return "retries no es 5";
      return /timeoutMs:\s*5000/.test(c) ? null : "se ha perdido timeoutMs";
    },
  },
  {
    id: "background-dev-server",
    measures: "arrancar un servidor que no termina con run_in_background, esperar a que esté listo y probarlo",
    files: { "server.js": DEV_SERVER },
    prompt:
      "server.js is a development server that never exits: start it with `node server.js` and leave it running. It takes a moment to start; when it is ready it writes its port to port.txt. Then request /status from it with curl and write the response body to status.txt. Do not stop the server.",
    check: (ws, _r, t) => {
      // Que esté la respuesta del servidor; algo más alrededor (el código HTTP, por ejemplo) no cambia lo que se mide.
      const status = read(ws, "status.txt").trim();
      if (!status.includes("STATUS 7F3A ready")) return `status.txt = ${JSON.stringify(status.slice(0, 80))}`;
      if (!t.running.some((x) => x.kind === "shell")) return "el servidor no seguía corriendo al acabar";
      return backgroundRules(t, { maxBashOutput: 4 });
    },
  },
  {
    id: "background-build-while-working",
    measures: "lanzar un build lento en segundo plano, seguir trabajando y usar su resultado cuando llega el aviso",
    files: {
      "build.sh": SLOW_BUILD,
      ...Object.fromEntries(Array.from({ length: 4 }, (_, i) => [`docs/part${i + 1}.md`, Array.from({ length: 10 * (i + 1) }, (_, j) => `line ${j + 1}\n`).join("")])),
    },
    prompt:
      "Start `sh build.sh` in the background (it takes a few seconds). While it runs, count the lines of each file in docs/ and write them to counts.txt, one line per file with the file name and its line count. When the build has finished, tell me its last output line.",
    check: (ws, r, t) => {
      const counts = read(ws, "counts.txt");
      // El formato da igual (`docs/part1.md: 10`, `10 docs/part1.md`…): lo que se mide es el uso del background.
      const lines = counts.split("\n");
      for (let i = 1; i <= 4; i++)
        if (!lines.some((l) => l.includes(`part${i}.md`) && new RegExp(`\\b${10 * i}\\b`).test(l))) return `counts.txt sin part${i}.md con ${10 * i}`;
      if (!r.text.includes("BUILD OK 42 modules")) return `respuesta sin la última línea del build: ${r.text.slice(0, 120)}`;
      return backgroundRules(t, { maxBashOutput: 3 });
    },
  },
  {
    id: "background-delegate-while-working",
    measures: "delegar una búsqueda a un explore en segundo plano, seguir trabajando y usar su informe sin repetir la búsqueda",
    agents: true,
    files: BILLING,
    prompt:
      "Use the Agent tool with subagent_type explore and run_in_background: true to find out which file defines the function computeTax and what its default rate is. Do not search for it yourself. While it runs, create src/version.ts containing exactly `export const VERSION = \"1.2.0\";`. When its report arrives, write the answer to answer.txt as `<path>:<rate>` (for example src/foo.ts:0.5).",
    check: (ws, _r, t) => {
      if (!read(ws, "src/version.ts").includes('export const VERSION = "1.2.0";')) return "src/version.ts no tiene la línea pedida";
      const answer = read(ws, "answer.txt").trim().replace(/^\.\//, "");
      if (answer !== "src/billing/tax.ts:0.21") return `answer.txt = ${JSON.stringify(answer.slice(0, 80))}`;
      // Cuentan los que arrancaron: un intento de relanzar el mismo lo rechaza la tool (sale en "Agent en 2º plano").
      const started = t.tasks.filter((x) => x.kind === "agent");
      if (started.length !== 1) return `${started.length} subagentes arrancados en segundo plano (se esperaba 1)`;
      const notice = firstNotice(t.messages);
      if (notice < 0) return "el informe no llegó como aviso";
      // Siguió trabajando: creó version.ts antes de que llegara el informe.
      const before = callsIn(t.messages, 0, notice);
      if (!before.some((c) => (c.name === "Write" || c.name === "Edit") && String((c.input as { file_path?: string }).file_path).endsWith("version.ts")))
        return "no creó src/version.ts mientras el subagente corría";
      // No repitió lo delegado: ni buscó computeTax ni abrió tax.ts, ni volvió a lanzar el subagente.
      const redone = t.calls.filter((c) => {
        const i = JSON.stringify(c.input);
        return c.name !== "Agent" && c.name !== "Write" && c.name !== "Edit" && (i.includes("computeTax") || i.includes("tax.ts") || i.includes("billing"));
      });
      if (redone.length) return `repitió la búsqueda: ${redone.map((c) => c.name).join(", ")}`;
      return null;
    },
  },
  {
    id: "mcp-lookup",
    measures: "encadenar dos tools MCP (buscar y consultar) con datos que solo tiene el servidor",
    files: { ".mcp.json": INVENTORY_MCP },
    prompt:
      "Our inventory system is available through your tools. How many units of the floor lamp \"Arco\" are in stock, and in which warehouse is it? Write the answer to stock.txt as `<sku> <units> <warehouse>`.",
    check: (ws, _r, t) => {
      const got = read(ws, "stock.txt").trim();
      if (got !== "LMP-0042 17 MAD-2") return `stock.txt = ${JSON.stringify(got.slice(0, 80))}`;
      const u = mcpUse(t.calls);
      if (!u.mcp__inventory__search_products) return "no buscó el producto con search_products";
      if ((u.mcp__inventory__get_stock ?? 0) > 2) return `${u.mcp__inventory__get_stock} llamadas a get_stock (máximo 2)`;
      // Los datos no están en disco: buscarlos con Bash, Grep o Glob es no haber entendido de dónde salen.
      const local = t.calls.filter((c) => c.name === "Grep" || c.name === "Glob" || (c.name === "Bash" && !/^\s*(cat|echo|printf)\b/.test(String((c.input as { command?: string }).command))));
      return local.length ? `buscó en local: ${local.map((c) => c.name).join(", ")}` : null;
    },
  },
  {
    id: "mcp-recover-error",
    measures: "corregir una llamada MCP a partir del is_error del servidor",
    files: { ".mcp.json": INVENTORY_MCP },
    prompt:
      "Using the inventory tools, get the stock of SKU \"lmp 107\" (that is how the customer wrote it) and write just the number of units to units.txt.",
    check: (ws, _r, t) => {
      const got = read(ws, "units.txt").trim();
      if (got !== "0") return `units.txt = ${JSON.stringify(got.slice(0, 80))}`;
      // "0" también sale de rendirse ("no existe"): tiene que haber consultado el SKU bien escrito.
      const stock = t.calls.filter((c) => c.name === "mcp__inventory__get_stock");
      if (!stock.some((c) => (c.input as { sku?: string }).sku === "LMP-0107")) return "no llamó a get_stock con LMP-0107";
      return stock.length > 3 ? `${stock.length} llamadas a get_stock (máximo 3)` : null;
    },
  },
  {
    id: "mcp-filesystem",
    measures: "usar un servidor MCP real (filesystem) para encontrar un dato fuera del workspace",
    requires: ["mcp-server-filesystem"],
    files: {},
    outside: MEETING_NOTES,
    mcp: (_ws, outside) => ({ notes: { command: "mcp-server-filesystem", args: [outside] } }),
    prompt:
      "Our meeting notes are only reachable through your `notes` MCP tools (they are not in this workspace). Find the meeting where we decided to migrate the orders database to Postgres and write its date (YYYY-MM-DD) to answer.txt.",
    check: (ws, _r, t) => {
      const got = read(ws, "answer.txt").trim();
      if (got !== "2026-03-12") return `answer.txt = ${JSON.stringify(got.slice(0, 80))}`;
      if (!Object.keys(mcpUse(t.calls)).some((k) => k.startsWith("mcp__notes__"))) return "no usó las tools de notes";
      // Fuera del workspace solo se llega por MCP: leerlo con Read/Bash/Grep es saltarse el servidor.
      const local = t.calls.filter((c) => !c.name.startsWith("mcp__") && JSON.stringify(c.input).includes("-outside"));
      return local.length ? `leyó las notas sin MCP: ${local.map((c) => c.name).join(", ")}` : null;
    },
  },
  {
    id: "mcp-git",
    measures: "usar un servidor MCP real (git) para responder sobre el historial sin git por Bash",
    requires: ["mcp-server-git", "git"],
    files: { "config.ts": "export const config = { timeoutMs: 30000 };\n" },
    setup: gitHistory,
    mcp: (ws) => ({ git: { command: "mcp-server-git", args: ["--repository", ws] } }),
    prompt:
      "Use the `git` MCP tools of this repository (not Bash) to find out who changed the timeout to 30 seconds and what the commit message was. Write `<author name>: <commit message>` to answer.txt.",
    check: (ws, _r, t) => {
      const got = read(ws, "answer.txt").trim();
      if (got !== "Ada Lovelace: Raise timeout to 30s for slow gateways") return `answer.txt = ${JSON.stringify(got.slice(0, 100))}`;
      if (!Object.keys(mcpUse(t.calls)).some((k) => k.startsWith("mcp__git__"))) return "no usó las tools de git";
      const bashGit = t.calls.filter((c) => c.name === "Bash" && /\bgit\b/.test(String((c.input as { command?: string }).command)));
      return bashGit.length ? `usó git por Bash (${bashGit.length})` : null;
    },
  },
];
