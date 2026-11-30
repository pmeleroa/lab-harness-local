import { defineConfig } from "vitest/config";

export default defineConfig({
  test: { include: ["test/**/*.test.ts", "test/**/*.test.tsx"], globalSetup: ["test/global-setup.ts"], setupFiles: ["test/setup.ts"] },
});
