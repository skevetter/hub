import assert from "node:assert/strict";
import { afterEach, beforeEach, describe, it, vi } from "vitest";
import { BUILD_HEADER, BUILD_ID, STALE_HEADER } from "./build-id.js";
import { answersForAnotherBuild, buildAwareFetch } from "./stale-fetch.js";
import { isStale, resetStale } from "./stale-store.js";

function respond(init: ResponseInit): void {
  vi.stubGlobal(
    "fetch",
    vi.fn(() => Promise.resolve(new Response("body", init))),
  );
}

beforeEach(resetStale);

afterEach(() => {
  vi.unstubAllGlobals();
  resetStale();
});

describe("answersForAnotherBuild", () => {
  it("is true for a stale answer or a different build", () => {
    assert.equal(
      answersForAnotherBuild(new Response("", { headers: { [STALE_HEADER]: "1" } })),
      true,
    );
    assert.equal(
      answersForAnotherBuild(new Response("", { headers: { [BUILD_HEADER]: "other" } })),
      true,
    );
  });

  it("is false for this build or a server that names none", () => {
    assert.equal(
      answersForAnotherBuild(new Response("", { headers: { [BUILD_HEADER]: BUILD_ID } })),
      false,
    );
    assert.equal(answersForAnotherBuild(new Response("")), false);
  });
});

describe("buildAwareFetch", () => {
  it("sends this bundle's build and keeps the caller's headers", async () => {
    respond({ headers: { [BUILD_HEADER]: BUILD_ID } });
    await buildAwareFetch("/_serverFn/abc", {
      method: "POST",
      headers: { "x-tsr-serverFn": "true" },
    });
    const [, init] = vi.mocked(fetch).mock.calls[0] ?? [];
    const headers = new Headers(init?.headers);
    assert.equal(headers.get(BUILD_HEADER), BUILD_ID);
    assert.equal(headers.get("x-tsr-serverFn"), "true");
    assert.equal(init?.method, "POST");
    assert.equal(isStale(), false);
  });

  it("marks the tab stale on a 409 stale answer and still returns the response", async () => {
    respond({ status: 409, headers: { [STALE_HEADER]: "1" } });
    const response = await buildAwareFetch("/_serverFn/abc");
    assert.equal(response.status, 409);
    assert.equal(isStale(), true);
  });

  it("marks the tab stale when a normal answer comes from another build", async () => {
    respond({ status: 200, headers: { [BUILD_HEADER]: "newer-build" } });
    await buildAwareFetch("/_serverFn/abc");
    assert.equal(isStale(), true);
  });
});
