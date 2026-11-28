import assert from "node:assert/strict";
import { afterEach, describe, it, vi } from "vitest";

const REGISTRY_KEY = Symbol.for("paseo-hub.build-id");

async function definedBuildId(): Promise<unknown> {
  vi.resetModules();
  const { default: config } = await import("../../vite.config.js");
  assert.equal(typeof config, "function");
  if (typeof config !== "function") throw new Error("unreachable");
  const resolved = config({ command: "build", mode: "production" });
  return resolved.define?.["__HUB_BUILD_ID__"];
}

afterEach(() => {
  vi.unstubAllEnvs();
  Reflect.deleteProperty(globalThis, REGISTRY_KEY);
});

describe("build id in the Vite config", () => {
  it("is the same for every build environment when GITHUB_SHA is unset", async () => {
    vi.stubEnv("GITHUB_SHA", "");
    Reflect.deleteProperty(globalThis, REGISTRY_KEY);

    // Vite loads the config file again for each environment; a fresh module must see the same id.
    const first = await definedBuildId();
    const second = await definedBuildId();

    assert.match(String(first), /^"local-[0-9a-f]{12}"$/u);
    assert.equal(second, first);
  });

  it("uses the first 12 characters of GITHUB_SHA", async () => {
    vi.stubEnv("GITHUB_SHA", "0123456789abcdef0123456789abcdef01234567");
    Reflect.deleteProperty(globalThis, REGISTRY_KEY);
    assert.equal(await definedBuildId(), '"0123456789ab"');
  });

  it("ignores a GITHUB_SHA that is not hex", async () => {
    vi.stubEnv("GITHUB_SHA", 'x"; drop');
    Reflect.deleteProperty(globalThis, REGISTRY_KEY);
    assert.match(String(await definedBuildId()), /^"local-[0-9a-f]{12}"$/u);
  });
});
