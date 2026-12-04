import { describe, expect, it } from "vitest";
import { ProjectCommandError } from "../projects/command-error.js";
import { respondRefusing } from "./refusal.js";

const context = { operation: "trigger.editor", component: "triggers" } as const;
const messages = { fallback: "Hub couldn't load this trigger.", forbidden: "Not allowed." };
const quiet = { logger: { warn() {}, error() {} } };

describe("answering a trigger request that failed", () => {
  it("marks an authorization refusal so the browser can lock what it showed", () => {
    const answer = respondRefusing(new ProjectCommandError("forbidden"), context, messages, quiet);
    expect(answer).toStrictEqual({
      status: "error",
      error: { message: "Not allowed." },
      refused: true,
    });
  });

  it("leaves a service failure unmarked", () => {
    const answer = respondRefusing(new Error("database down"), context, messages, quiet);
    expect(answer.status).toBe("error");
    expect(answer).not.toHaveProperty("refused");
  });
});
