import assert from "node:assert/strict";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, it } from "vitest";
import { ConcurrencyNotice } from "./run-concurrency.js";
import type { RunConcurrencyNote } from "./run-queue.js";

function notice(note: RunConcurrencyNote | undefined, status: string) {
  return renderToStaticMarkup(
    <ConcurrencyNotice
      note={note}
      status={status}
      linkClassName="underline"
      activityHref="/o/acme/activity"
    >
      otherwise
    </ConcurrencyNotice>,
  );
}

describe("what a run page says about the concurrency limit", () => {
  it("counts the runs a waiting run is behind", () => {
    assert.match(notice({ state: "waiting", ahead: 2 }, "running"), /Waiting for 2 earlier runs/u);
    assert.match(notice({ state: "waiting", ahead: 1 }, "running"), /Waiting for 1 earlier run</u);
    assert.match(notice({ state: "waiting", ahead: 0 }, "running"), /Waiting to start/u);
  });

  it("drops the wait once the live status has moved on", () => {
    assert.equal(notice({ state: "waiting", ahead: 2 }, "succeeded"), "otherwise");
  });

  it("links a replaced run to the one that replaced it", () => {
    const markup = notice({ state: "replaced", byRunId: "newer" }, "canceled");

    assert.match(markup, /Replaced by a newer run/u);
    assert.match(markup, /href="\/o\/acme\/activity\/newer"/u);
  });

  it("says why a run was canceled before it started", () => {
    const off = notice({ state: "canceled_by_trigger", cause: "turned_off" }, "canceled");
    const deleted = notice({ state: "canceled_by_trigger", cause: "deleted" }, "canceled");

    assert.match(off, /Canceled because the trigger was turned off/u);
    assert.match(deleted, /Canceled because the trigger was deleted/u);
  });

  it("links a skipped run to the one which was in its way", () => {
    const markup = notice({ state: "skipped", holderRunId: "older" }, "rejected");

    assert.match(markup, /Skipped because the trigger was busy/u);
    assert.match(markup, /href="\/o\/acme\/activity\/older"/u);
  });
});
