import { describe, expect, it } from "vitest";
import { compileHubConfig } from "../../config/compiler.js";
import {
  findManualTrigger,
  manualRunEligibility,
  type ManualRunIdentity,
  type ManualRunEligibility,
} from "./provider.js";

const step = {
  id: "work",
  environment: "runner",
  max_runtime: "10m",
  idle_timeout: "1m",
  agent: { provider: "codex" },
  prompt: [{ text: "go ${{ paseo.prompt }}" }],
};

const scriptStep = { id: "work", environment: "runner", max_runtime: "10m", script: "true" };

function triggers(
  options: {
    name?: string;
    users?: string[];
    inputs?: Record<string, unknown>;
    filterInputs?: Record<string, string>;
    script?: boolean;
  } = {},
) {
  const { name = "deploy", script, inputs, filterInputs } = options;
  const users = options.users ?? (script ? ["member@example.test"] : ["*"]);
  return compileHubConfig({
    environments: [{ name: "runner", kind: "daemon", daemon: "runner", cwd: "/repo" }],
    triggers: [
      {
        name,
        on: "manual.run",
        max_runtime: "1h",
        filters: {
          from_users: users,
          ...(filterInputs === undefined ? {} : { inputs: filterInputs }),
        },
        ...(inputs === undefined ? {} : { inputs }),
        steps: [script ? scriptStep : step],
      },
    ],
  }).triggers;
}

const browser = (actor: string): ManualRunIdentity => ({
  actor,
  authenticatedBy: { kind: "browser-session", credentialId: "user-1", boundActor: null },
});

function eligibility(
  compiled: ReturnType<typeof triggers>,
  trigger: string,
  identity = browser("member@example.test"),
): ManualRunEligibility {
  return manualRunEligibility(compiled, { trigger, identity });
}

const modeInput = { mode: { type: "string", default: "dev" } };

describe("manual run eligibility", () => {
  it("accepts a caller on a wildcard or named allowlist", () => {
    expect(eligibility(triggers(), "deploy")).toStrictEqual({ eligible: true });
    expect(eligibility(triggers({ users: ["member@example.test"] }), "deploy")).toStrictEqual({
      eligible: true,
    });
  });

  it("matches the compiled name exactly", () => {
    const compiled = triggers({ name: "request" });
    expect(findManualTrigger(compiled, "request")?.on).toBe("manual.run");
    expect(findManualTrigger(compiled, "paseo-request")).toBeUndefined();
    expect(eligibility(compiled, "paseo-request")).toStrictEqual({
      eligible: false,
      reason: "trigger_not_found",
    });
  });

  it("refuses a caller outside the allowlist without saying who is on it", () => {
    const result = eligibility(triggers({ users: ["someone-else"] }), "deploy");
    expect(result).toStrictEqual({ eligible: false, reason: "actor_forbidden" });
    expect(JSON.stringify(result)).not.toContain("someone-else");
  });

  it("refuses an empty allowlist", () => {
    expect(eligibility(triggers({ users: [] }), "deploy")).toStrictEqual({
      eligible: false,
      reason: "actor_forbidden",
    });
  });

  it("refuses a script workflow to a browser session", () => {
    expect(eligibility(triggers({ script: true }), "deploy")).toStrictEqual({
      eligible: false,
      reason: "key_actor_required",
    });
  });

  it.each([
    ["required input without a default", { count: { type: "number", required: true } }, false],
    ["defaulted input", { count: { type: "number", default: 2 } }, true],
    ["optional input", { count: { type: "number" } }, true],
  ])("treats an empty invocation with a %s", (_label, inputs, eligible) => {
    expect(eligibility(triggers({ inputs }), "deploy")).toStrictEqual(
      eligible ? { eligible: true } : { eligible: false, reason: "invalid_input" },
    );
  });

  it.each([
    ["a default that fails the input filters", modeInput, { mode: "prod" }, false],
    ["a default that passes the input filters", modeInput, { mode: "dev" }, true],
    [
      "an optional filtered input with no default",
      { mode: { type: "string" } },
      { mode: "dev" },
      false,
    ],
  ])(
    "applies the input filters to an empty invocation with %s",
    (_label, inputs, filterInputs, eligible) => {
      expect(eligibility(triggers({ inputs, filterInputs }), "deploy")).toStrictEqual(
        eligible ? { eligible: true } : { eligible: false, reason: "trigger_filters_rejected" },
      );
    },
  );

  it("reports a required input before the input filters, as dispatch does", () => {
    const inputs = { ...modeInput, count: { type: "number", required: true } };
    const compiled = triggers({ inputs, filterInputs: { mode: "prod" } });
    expect(eligibility(compiled, "deploy")).toStrictEqual({
      eligible: false,
      reason: "invalid_input",
    });
  });
});
