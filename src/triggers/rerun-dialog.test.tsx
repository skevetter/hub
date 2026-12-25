import assert from "node:assert/strict";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, it } from "vitest";
import { RunDetailView } from "./run-detail.js";
import { rerunDescription } from "./rerun-dialog.js";
import { runDetailFixture } from "./test-utils/run-detail.js";

const actions = {
  check: () => Promise.reject(new Error("unused")),
  start: () => Promise.reject(new Error("unused")),
};

function page(status: string, extra: Partial<typeof runDetailFixture> = {}) {
  const detail = { ...runDetailFixture, ...extra };
  return renderToStaticMarkup(
    createElement(RunDetailView, {
      detail,
      organizationSlug: "acme",
      rerun: actions,
      timeline: { ...detail.timeline, status },
    }),
  );
}

describe("running a run again from its page", () => {
  it.each(["succeeded", "canceled"])("offers it once in the header when %s", (status) => {
    assert.equal(page(status).match(/>Run again</gu)?.length, 1);
    assert.doesNotMatch(page(status), /data-slot="sticky-actions"/u);
  });

  it.each(["failed", "timed_out"])("also holds it above the phone bar when %s", (status) => {
    assert.match(page(status), /data-slot="sticky-actions"/u);
  });

  it.each(["running", "rejected"])("offers nothing while %s", (status) => {
    assert.doesNotMatch(page(status), />Run again</u);
  });

  it("links a re-run and its original to each other", () => {
    const markup = page("succeeded", {
      run: { ...runDetailFixture.run, rerunOf: "earlier" },
      reruns: [{ runId: "later", createdAt: "2026-12-01T00:00:00.000Z" }],
    });
    assert.match(markup, /Run again from<\/dt>.*href="\/o\/acme\/activity\/earlier"/su);
    assert.match(markup, /Run again as<\/dt>.*href="\/o\/acme\/activity\/later"/su);
  });

  it("says a reply will be posted again only when the trigger replies", () => {
    assert.equal(
      rerunDescription("review", true),
      "Runs review again with the same event and the trigger as it is now. The agent's reply will be posted to the original thread again.",
    );
    assert.equal(
      rerunDescription("nightly", false),
      "Runs nightly again with the same event and the trigger as it is now.",
    );
  });
});
