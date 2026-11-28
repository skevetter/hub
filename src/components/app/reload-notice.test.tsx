import assert from "node:assert/strict";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, describe, it } from "vitest";
import { markStale, resetStale } from "../../deploy-sync/stale-store.js";
import { ReloadNotice } from "./reload-notice.js";

afterEach(resetStale);

describe("ReloadNotice", () => {
  it("renders nothing while the tab is current", () => {
    assert.equal(renderToStaticMarkup(<ReloadNotice />), "");
  });
});

describe("stale store", () => {
  it("renders nothing on the server even when stale, so hydration matches", () => {
    markStale();
    assert.equal(renderToStaticMarkup(<ReloadNotice />), "");
  });
});
