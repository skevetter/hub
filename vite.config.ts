import { randomBytes } from "node:crypto";
import { fileURLToPath } from "node:url";
import { config as loadDotenv } from "dotenv";
import { defineConfig } from "vite";
import react from "@vitejs/plugin-react";
import tailwindcss from "@tailwindcss/vite";
import { tanstackStart } from "@tanstack/react-start/plugin/vite";

// One value per build, shared by the client and server bundles. It carries no secret: a public
// commit SHA in CI, a random token for a local build.
function buildId(): string {
  const sha = process.env["GITHUB_SHA"] ?? "";
  return /^[0-9a-f]{7,64}$/iu.test(sha)
    ? sha.slice(0, 12)
    : `local-${randomBytes(6).toString("hex")}`;
}

export default defineConfig(({ command, isPreview }) => {
  if (command === "serve" && !isPreview) loadDotenv();

  return {
    build: { outDir: ".output" },
    define: { __HUB_BUILD_ID__: JSON.stringify(command === "build" ? buildId() : "dev") },
    envDir: false,
    resolve: { alias: { "@": fileURLToPath(new URL("./src", import.meta.url)) } },
    plugins: [tanstackStart({ server: { entry: "./start-server.ts" } }), tailwindcss(), react()],
  };
});
