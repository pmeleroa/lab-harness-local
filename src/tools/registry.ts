import type { ToolSpec } from "../providers/canonical.js";
import { type Tool, toolSpec } from "./types.js";

export type ParsedCall =
  | { ok: true; tool: Tool; input: unknown }
  | { ok: false; error: string };

export class ToolRegistry {
  private tools = new Map<string, Tool>();
  private specCache: ToolSpec[] | null = null;
  /** Tools que existen pero no se envían al modelo hasta que se activan (carga diferida de schemas). */
  private deferred = new Set<string>();
  private active = new Set<string>();

  register(...tools: Tool[]): this {
    for (const t of tools) {
      if (this.tools.has(t.name)) throw new Error(`Duplicate tool: ${t.name}`);
      this.tools.set(t.name, t);
    }
    this.specCache = null;
    return this;
  }

  /** Quita las tools cuyo nombre cumple `pred` (las MCP, al cambiar la lista de un servidor). */
  unregister(pred: (name: string) => boolean): this {
    for (const name of [...this.tools.keys()]) if (pred(name)) this.tools.delete(name);
    this.specCache = null;
    return this;
  }

  /** Marca como diferidas exactamente estas tools (las demás dejan de estarlo). Las ya activadas siguen activas. */
  setDeferred(names: Iterable<string>): this {
    this.deferred = new Set(names);
    this.specCache = null;
    return this;
  }

  /** Activa tools diferidas: desde la siguiente petición, el modelo recibe su schema. */
  activate(names: Iterable<string>): this {
    for (const n of names) this.active.add(n);
    this.specCache = null;
    return this;
  }

  /** Las diferidas que aún no se han activado. */
  pendingDeferred(): string[] {
    return [...this.deferred].filter((n) => this.tools.has(n) && !this.active.has(n));
  }

  get(name: string): Tool | undefined {
    return this.tools.get(name);
  }

  /** Todas las registradas, también las diferidas sin activar. */
  all(): Tool[] {
    return [...this.tools.values()];
  }

  names(): string[] {
    return [...this.tools.keys()];
  }

  /** Orden estable: cambiarlo invalida la caché de prompt. */
  specs(): ToolSpec[] {
    this.specCache ??= [...this.tools.values()].filter((t) => !this.deferred.has(t.name) || this.active.has(t.name)).map(toolSpec);
    return this.specCache;
  }

  /** Si la llamada puede ir en paralelo con otras de solo lectura. Un input inválido falla sin efectos: también. */
  isReadOnly(name: string, rawInput: unknown): boolean {
    const parsed = this.parse(name, rawInput);
    if (!parsed.ok) return true;
    const ro = parsed.tool.readOnly;
    return typeof ro === "function" ? ro(parsed.input) : ro;
  }

  /** Valida el input del modelo. El error vuelve al modelo como tool_result para que se corrija. */
  parse(name: string, rawInput: unknown): ParsedCall {
    const tool = this.tools.get(name);
    if (!tool) return { ok: false, error: `Unknown tool: ${name}. Available tools: ${this.names().join(", ")}` };
    const r = tool.schema.safeParse(rawInput);
    if (!r.success) {
      const issues = r.error.issues.map((i) => `- ${i.path.join(".") || "(root)"}: ${i.message}`).join("\n");
      return { ok: false, error: `Invalid input for ${name}:\n${issues}` };
    }
    return { ok: true, tool, input: r.data };
  }
}
