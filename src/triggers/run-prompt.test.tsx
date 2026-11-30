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
    assert.doesNotMatch(markup, /No prompt was recorded/u);
  });

  it("says why there is no prompt", () => {
    assert.equal(
      promptAbsence({ source: "webhook.received", payloadExpiredAt: null }),
      "Webhook runs do not store a prompt.",
    );
    assert.equal(
      promptAbsence({ source: "manual.run", payloadExpiredAt: EXPIRED_AT }),
      "The prompt expired under this Hub's retention policy.",
    );
    assert.equal(
      promptAbsence({ source: "manual.run", payloadExpiredAt: null }),
      "No prompt was recorded for this run.",
    );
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
