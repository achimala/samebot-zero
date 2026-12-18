import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    include: ["{src,scripts}/**/*.{test,spec}.ts"],
    testTimeout: 30000,
  },
});

