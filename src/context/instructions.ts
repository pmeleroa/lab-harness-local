import { existsSync, readFileSync } from "node:fs";
import path from "node:path";
import type { SystemPart } from "../providers/canonical.js";

/** El fichero de instrucciones del proyecto. */
export const INSTRUCTIONS_FILENAME = "AGENTS.md";
/** Los que se buscan, por orden: `AGENTS.md` y, por compatibilidad, `CLAUDE.md`. Con los dos, gana el primero. */
export const INSTRUCTIONS_FILENAMES = [INSTRUCTIONS_FILENAME, "CLAUDE.md"];

export const SYSTEM_PROMPT = [
  "You are a coding assistant that works on the repository in the workspace.",
  "Grep searches file contents with a regular expression; Glob finds files by name. Use them to find where",
  "something is implemented, then Read the file. To change a file, Read it first and then use Edit with an exact",
  "old_string; use Write only to create a file. Use Bash to run commands such as tests or builds. If an action is",
  "denied, do not retry it: say so and ask the user how to proceed. Do not guess file contents. When you are done,",
  "answer concisely.",
].join("\n");

/**
 * Las instrucciones del proyecto: el `AGENTS.md` de la raíz del workspace (o, si no hay, su `CLAUDE.md`), si existe y
 * no está vacío. Van en el system prompt, que no forma parte de `messages`: ni la limpieza ni la compaction lo tocan,
 * y se envía entero en cada petición, así que cada línea cuesta contexto en cada turno. Que esté disponible no
 * garantiza que el modelo lo cumpla.
 */
export function loadInstructions(workspace: string): string | null {
  const name = INSTRUCTIONS_FILENAMES.find((n) => existsSync(path.join(workspace, n)));
  if (!name) return null;
  const content = readFileSync(path.join(workspace, name), "utf8").trim();
  return content ? `# Project instructions\n<project_instructions path="${name}">\n${content}\n</project_instructions>` : null;
}

export interface SystemPromptOptions {
  workspace: string;
  /** Catálogo de skills (ver skills/loader.ts): solo si el agente tiene la tool Skill. */
  skillCatalog?: string | null;
  /** Lo que un subagente sabe de su papel y las instrucciones de su tipo. */
  extra?: string;
}

/**
 * El system prompt de un agente, principal o subagente: el prompt base con el workspace, las instrucciones del
 * proyecto, el catálogo de skills y lo propio del subagente. Todo es estable durante la sesión: nada volátil (la hora,
 * el estado de git) va aquí.
 */
export function buildSystemPrompt(o: SystemPromptOptions): SystemPart[] {
  const instructions = loadInstructions(o.workspace);
  return [
    { text: `${SYSTEM_PROMPT}\nWorkspace: ${o.workspace}` },
    ...(instructions ? [{ text: instructions }] : []),
    ...(o.skillCatalog ? [{ text: o.skillCatalog }] : []),
    ...(o.extra ? [{ text: o.extra }] : []),
  ];
}
