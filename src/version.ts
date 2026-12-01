import { readFileSync } from "node:fs";

// En el binario de bun no hay package.json al lado: scripts/build-binary.ts
// sustituye HARNESS_VERSION por la versión al compilar.
declare const HARNESS_VERSION: string | undefined;

function fromPackageJson(): string {
  // Tanto src/ (tsx) como dist/ (tsc) están un nivel por debajo de package.json.
  const pkg = JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8"));
  return pkg.version;
}

export const VERSION: string = typeof HARNESS_VERSION === "string" ? HARNESS_VERSION : fromPackageJson();
