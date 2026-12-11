import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    include: ["{src,scripts}/**/*.{test,spec}.ts"],
    maxWorkers: 10,
    testTimeout: 30000,
  },
});

