import assert from "node:assert/strict";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, it } from "vitest";
import { promptAbsence, RunPromptSection } from "./run-prompt.js";
import { RunDetailView } from "./run-detail.js";
import { runDetailFixture } from "./test-utils/run-detail.js";

const run = runDetailFixture.run;
const EXPIRED_AT = "2026-11-17T10:00:00.000Z";

function show(overrides: Partial<typeof run>) {
  return renderToStaticMarkup(createElement(RunPromptSection, { run: { ...run, ...overrides } }));
}

describe("run prompt", () => {
  it("shows the stored prompt as text with a copy button", () => {
    const prompt = "Review <b>this</b> change\nthen summarize";
    const markup = show({ prompt });
    assert.match(markup, /<h2[^>]*>Prompt<\/h2>/u);
    assert.match(markup, /Review &lt;b&gt;this&lt;\/b&gt; change/u);
    assert.doesNotMatch(markup, /<b>this/u);
    assert.match(markup, /aria-label="Copy prompt"/u);
    assert.doesNotMatch(markup, /started without a message/u);
  });

  it.each([
    ["webhook.received", null, "Prompts are not shown for webhook runs."],
    ["manual.run", EXPIRED_AT, "The prompt expired under this Hub&#x27;s retention policy."],
    [
      "github.workflow_run",
      null,
      "This run started without a message. Its agents follow the prompts in the trigger.",
    ],
  ])("says why there is no prompt for %s expiring %s", (source, payloadExpiredAt, line) => {
    const markup = show({ source, payloadExpiredAt });
    assert.ok(markup.includes(line), line);
    assert.doesNotMatch(markup, /Copy prompt/u);
    assert.equal(promptAbsence({ source, payloadExpiredAt }).replace("'", "&#x27;"), line);
  });

  it("does not speak of agents for a run which has none", () => {
    const markup = renderToStaticMarkup(
      createElement(RunPromptSection, { run: { ...run, prompt: null }, runsNoAgent: true }),
    );
    assert.match(markup, /This run started without a message\./u);
    assert.doesNotMatch(markup, /agents/u);
  });

  it("reports expiry before the webhook reason and offers no copy button", () => {
    const markup = show({ source: "webhook.received", payloadExpiredAt: EXPIRED_AT });
    assert.match(markup, /expired under this Hub&#x27;s retention policy/u);
    assert.doesNotMatch(markup, /Copy prompt/u);
  });

  it("sits above the run facts on the run page", () => {
    const detail = { ...runDetailFixture, run: { ...run, prompt: "Plan the work" } };
    const markup = renderToStaticMarkup(createElement(RunDetailView, { detail }));
    assert.ok(markup.indexOf("Plan the work") > 0);
    assert.ok(markup.indexOf("Plan the work") < markup.indexOf(">Source<"));
  });
});
