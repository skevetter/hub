import { randomBytes } from "node:crypto";
import { fileURLToPath } from "node:url";
import { config as loadDotenv } from "dotenv";
import { defineConfig } from "vite";
import react from "@vitejs/plugin-react";
import tailwindcss from "@tailwindcss/vite";
import { tanstackStart } from "@tanstack/react-start/plugin/vite";

// One value per build, shared by the client and server bundles. Vite loads this file once per
// build environment, so a value made while loading would differ between them; the process-wide
// registry keeps the first one. It carries no secret: a public commit SHA in CI, a random token
// for a local build.
const BUILD_ID_KEY = Symbol.for("paseo-hub.build-id");

function buildId(): string {
  const existing: unknown = Reflect.get(globalThis, BUILD_ID_KEY);
  if (typeof existing === "string") return existing;
  const sha = process.env["GITHUB_SHA"] ?? "";
  const id = /^[0-9a-f]{7,64}$/iu.test(sha)
    ? sha.slice(0, 12)
    : `local-${randomBytes(6).toString("hex")}`;
  Reflect.set(globalThis, BUILD_ID_KEY, id);
  return id;
}

export default defineConfig(({ command, isPreview }) => {
  if (command === "serve" && !isPreview) loadDotenv();

  return {
    build: { outDir: ".output", minify: false },
    define: {
      __HUB_BUILD_ID__: JSON.stringify(command === "build" ? buildId() : "dev"),
      "process.env.NODE_ENV": JSON.stringify("development"),
    },
    envDir: false,
    resolve: { alias: { "@": fileURLToPath(new URL("./src", import.meta.url)) } },
    plugins: [tanstackStart({ server: { entry: "./start-server.ts" } }), tailwindcss(), react()],
  };
});
