// Compila harness a un ejecutable único con bun.
//   bun scripts/build-binary.ts [--target bun-linux-x64] [--outfile dist-bin/harness]
import { readFileSync } from "node:fs";
import { parseArgs } from "node:util";

const { values } = parseArgs({
  options: {
    target: { type: "string" },
    outfile: { type: "string", default: "dist-bin/harness" },
  },
});

const result = await Bun.build({
  entrypoints: ["scripts/bun-entry.ts"],
  minify: true,
  define: { HARNESS_VERSION: JSON.stringify(JSON.parse(readFileSync("package.json", "utf8")).version) },
  compile: { outfile: values.outfile!, ...(values.target ? { target: values.target as any } : {}) },
  plugins: [
    {
      // Ink solo carga react-devtools-core con DEV=true; no lo distribuimos.
      name: "stub-react-devtools",
      setup(build) {
        build.onResolve({ filter: /^react-devtools-core$/ }, () => ({ path: "stub", namespace: "stub" }));
        build.onLoad({ filter: /.*/, namespace: "stub" }, () => ({
          contents: "export default { connectToDevTools() {} };",
          loader: "js",
        }));
      },
    },
  ],
});

if (!result.success) {
  for (const log of result.logs) console.error(log);
  process.exit(1);
}
console.log(`binario: ${values.outfile}`);
