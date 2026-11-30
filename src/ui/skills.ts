import { readFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { type Skill, parseSkillFile } from "../skills/loader.js";
import { compact } from "./footer.js";
import { type Theme, plain } from "./theme.js";

/** Tokens del cuerpo de la skill (~4 caracteres/token): lo que entra en el contexto al invocarla. */
export function skillTokens(s: Skill): number {
  try {
    return Math.ceil(parseSkillFile(readFileSync(s.file, "utf8")).body.length / 4);
  } catch {
    return 0;
  }
}

const home = (p: string) => (p.startsWith(os.homedir() + path.sep) ? `~/${path.relative(os.homedir(), p)}` : p);

/** Listado de /skills: nombre, origen, peso al cargarla, quién la invoca y descripción. */
export function formatSkills(skills: Skill[], o: { width?: number; workspace?: string } = {}, t: Theme = plain): string {
  if (!skills.length)
    return `${t.muted("No hay skills. Crea una en")} ${t.path(".harness/skills/<nombre>/SKILL.md")} ${t.muted("(proyecto) o")} ${t.path("~/.harness/skills/<nombre>/SKILL.md")} ${t.muted("(usuario).")}\n`;

  const rows = skills.map((s) => ({ s, tokens: compact(skillTokens(s)) }));
  const nameW = Math.max(...skills.map((s) => s.name.length)) + 1;
  const tokW = Math.max(...rows.map((r) => r.tokens.length));
  const fixed = 2 + nameW + 2 + 9 + 2 + tokW + 2 + 6 + 2;
  const descW = Math.max(20, (o.width ?? 100) - 1 - fixed);
  const clip = (d: string) => (d.length > descW ? `${d.slice(0, descW - 1)}…` : d);

  const out = [""];
  for (const { s, tokens } of rows) {
    const who = s.modelInvocable ? t.ok("auto  ") : t.muted("manual");
    out.push(
      `  ${t.accent(`/${s.name}`.padEnd(nameW))}  ${t.muted(s.source.padEnd(9))}  ${t.bold(tokens.padStart(tokW))}  ${who}  ${clip(s.description)}`,
    );
  }
  const dirs = [...new Set(skills.map((s) => path.dirname(s.dir)))];
  out.push(
    "",
    t.muted(`  ${skills.length} skill${skills.length === 1 ? "" : "s"} · tokens al cargarla · auto = el modelo la invoca cuando encaja; manual = solo con /nombre`),
    t.muted(`  desde: ${dirs.map((d) => (o.workspace && d.startsWith(o.workspace + path.sep) ? `./${path.relative(o.workspace, d)}` : home(d))).join(", ")}`),
  );
  return `${out.join("\n")}\n`;
}
