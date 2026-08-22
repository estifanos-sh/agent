import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    environment: "edge-runtime",
    include: [
      "src/component/**/*.test.ts",
      "src/react/**/*.test.ts",
      "src/streaming/**/*.test.ts",
      "src/vercel/v2.test.ts",
      "src/validators.test.ts",
      "src/index.typecheck.test.ts",
      "src/eslintConfig.test.ts",
    ],
    typecheck: {
      tsconfig: "./tsconfig.test.json",
    },
  },
});
