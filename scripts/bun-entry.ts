// Punto de entrada para `bun build --compile`: embebe los .wasm de tree-sitter
// en el binario y le pasa sus rutas a BashParser antes de cargar el CLI.
import runtime from "../node_modules/web-tree-sitter/web-tree-sitter.wasm" with { type: "file" };
import bash from "../node_modules/tree-sitter-bash/tree-sitter-bash.wasm" with { type: "file" };

(globalThis as any).__HARNESS_WASM__ = { runtime, bash };
await import("../src/cli.ts");
