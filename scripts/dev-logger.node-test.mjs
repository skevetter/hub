import assert from "node:assert/strict";
import { fileURLToPath } from "node:url";
import { test } from "node:test";
import { createServer } from "vite";

// `npm run dev` evaluates server modules through Vite's module runner, where pino cannot tell
// which file asked for its transport. Vitest does not reproduce that, so this uses Vite itself.
test("the logger loads under the Vite dev server", async () => {
  delete process.env.NODE_ENV;
  const server = await createServer({
    root: fileURLToPath(new URL("..", import.meta.url)),
    configFile: false,
    logLevel: "silent",
    server: { middlewareMode: true, ws: false },
    optimizeDeps: { noDiscovery: true, include: [] },
  });
  try {
    const { logger } = await server.ssrLoadModule("/src/logger.ts");
    assert.equal(typeof logger.info, "function");
  } finally {
    await server.close();
  }
});
