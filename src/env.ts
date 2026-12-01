import { readFileSync } from "node:fs";
import path from "node:path";
import { parseEnv } from "node:util";

export interface EnvLoad {
  /** Fichero leído, o null si no había (solo posible con el .env por defecto). */
  file: string | null;
  /** Variables definidas desde el fichero. */
  loaded: string[];
  /** Variables del fichero que ya estaban en el entorno: gana el entorno. */
  skipped: string[];
}

/**
 * Carga un .env en `env`. Sin `file`, el `.env` del workspace, que es opcional; con `file` (--env,
 * relativo al workspace), tiene que existir. Las variables que ya trae el entorno no se sobrescriben,
 * así `ANTHROPIC_API_KEY=... harness` sigue mandando sobre el fichero.
 */
export function loadEnvFile(workspace: string, file?: string, env: NodeJS.ProcessEnv = process.env): EnvLoad {
  const target = path.resolve(workspace, file ?? ".env");
  let raw: string;
  try {
    raw = readFileSync(target, "utf8");
  } catch (e) {
    if (!file && (e as NodeJS.ErrnoException).code === "ENOENT") return { file: null, loaded: [], skipped: [] };
    throw new Error(`No se puede leer el fichero de entorno ${target}: ${(e as Error).message}`);
  }
  const out: EnvLoad = { file: target, loaded: [], skipped: [] };
  for (const [k, v] of Object.entries(parseEnv(raw))) {
    if (env[k] !== undefined) out.skipped.push(k);
    else {
      env[k] = v;
      out.loaded.push(k);
    }
  }
  return out;
}
