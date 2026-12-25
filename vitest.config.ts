import { defineConfig } from "vitest/config";
import react from "@vitejs/plugin-react";
import { tanstackStart } from "@tanstack/react-start/plugin/vite";
import { ProgressReporter } from "./scripts/vitest-progress-reporter.mjs";

export default defineConfig({
  ...(process.env["HUB_VITEST_CACHE_DIR"] && { cacheDir: process.env["HUB_VITEST_CACHE_DIR"] }),
  plugins: [tanstackStart({ server: { entry: "./start-server.ts" } }), react()],
  test: {
    ...(process.env["HUB_TEST_PROGRESS_FILE"] && {
      reporters: ["default", "json", new ProgressReporter()],
    }),
    environment: "node",
    testTimeout: 30_000,
    // The first PGlite database in a worker is migrated inside a hook, which a busy runner does slowly.
    hookTimeout: 30_000,
    setupFiles: [
      "./src/test-utils/real-timers.ts",
      "./src/test-utils/database-timers.ts",
      "./src/test-utils/reset-modules.ts",
      "./src/test-utils/release-test-databases.ts",
    ],
    pool: "forks",
    maxWorkers: 1,
    isolate: false,
    clearMocks: false,
    exclude: ["**/node_modules/**", "**/dist/**", "**/.output/**", "**/.claude/**", "e2e/**"],
    server: {
      deps: {
        inline: [/@tanstack\/.*start/u],
      },
    },
  },
});
