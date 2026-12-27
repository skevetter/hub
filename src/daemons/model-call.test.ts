import { describe, expect, it } from "vitest";
import { explainFailure } from "../run-timeline/explain.js";
import { modelFailureReason, safeAgentReport } from "./model-call.js";

describe("model call failures", () => {
  it("keeps a report that quotes an API error on a later line", () => {
    expect(
      safeAgentReport("I reproduced the issue:\nAPI Error: 401 (quoted response)", undefined),
    ).toBe("I reproduced the issue:\nAPI Error: 401 (quoted response)");
  });

  it("does not show raw daemon error text", () => {
    expect(
      safeAgentReport("API Error: 401 (private details)", {
        agentError: { error: "API Error: 401 (private details)" },
      }),
    ).toBeUndefined();
  });
  it.each([
    [
      "authentication_failed",
      "The model service refused the sign-in or API key.",
      "Sign in again on the daemon or check the API key it uses.",
    ],
    [
      "rate_limit_error",
      "The model service refused the call because of a usage or rate limit.",
      "Check the account's usage limit and try again when it resets.",
    ],
    [
      "billing_error",
      "The model service refused the call because of a billing problem.",
      "Check the account's balance and billing settings.",
    ],
    [
      "model_not_found",
      "The model service could not find the selected model.",
      "Choose a model available to the account on the trigger step.",
    ],
    [
      "ECONNREFUSED",
      "The agent could not reach the model service.",
      "Check that the model service is up and that the daemon can reach it.",
    ],
  ])("explains %s without repeating daemon text", (code, message, next) => {
    const reason = modelFailureReason({ turnFailed: { code, error: "private details" } });
    expect(explainFailure(reason ?? "agent_interrupted", {})).toEqual({ message, next });
  });

  it.each([
    ['API Error: 401 {"type":"authentication_error"}', "model_authentication_failed"],
    ["You've hit your usage limit", "model_rate_limited"],
    ["Your credit balance is too low", "model_billing_failed"],
    ["The model claude-test was not found", "model_not_found"],
    ["Unable to connect to API", "model_service_unreachable"],
    ["The process exited with code 1", undefined],
  ])("classifies a state carrying only %s", (error, reason) => {
    expect(modelFailureReason({ agentError: { error } })).toBe(reason);
  });

  it("prefers a known code over either source's text", () => {
    expect(
      modelFailureReason({
        turnFailed: { code: "rate_limit_error", error: "network error" },
        agentError: { error: "authentication failed" },
      }),
    ).toBe("model_rate_limited");
    expect(modelFailureReason({ turnFailed: { code: "unknown", error: "HTTP 429" } })).toBe(
      "model_rate_limited",
    );
  });

  it("only explains a silent deadline when Hub was watching for a response", () => {
    expect(modelFailureReason(undefined, true)).toBeUndefined();
    expect(modelFailureReason({ watching: true })).toBeUndefined();
    expect(modelFailureReason({ watching: true, answered: true }, true)).toBeUndefined();
    const reason = modelFailureReason({ watching: true }, true);
    expect(explainFailure(reason ?? "step_hard_timeout", {})).toEqual({
      message: "The model never answered.",
      next: "Check the account's usage limit and that the model service is up.",
    });
  });
});
