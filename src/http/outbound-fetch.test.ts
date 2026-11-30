import assert from "node:assert/strict";
import { describe, it } from "vitest";
import { outboundFetch } from "./outbound-fetch.js";

function recordingFetch() {
  const inits: Array<RequestInit | undefined> = [];
  const request: typeof fetch = (_input, init) => {
    inits.push(init);
    return Promise.resolve(new Response("{}"));
  };
  return { request, inits };
}

describe("outboundFetch", () => {
  it("refuses redirects by default and keeps the other options", async () => {
    const { request, inits } = recordingFetch();
    const signal = AbortSignal.timeout(1_000);

    await outboundFetch(request)("https://example.test/a", { method: "POST", signal });

    assert.equal(inits[0]?.redirect, "error");
    assert.equal(inits[0]?.method, "POST");
    assert.equal(inits[0]?.signal, signal);
  });

  it("refuses redirects when no options are passed", async () => {
    const { request, inits } = recordingFetch();

    await outboundFetch(request)("https://example.test/a");

    assert.equal(inits[0]?.redirect, "error");
  });

  it("keeps headers and a followed redirect mode the caller chose", async () => {
    const { request, inits } = recordingFetch();
    const headers = new Headers({ authorization: "Bearer token" });

    await outboundFetch(request)("https://example.test/a", { headers, redirect: "follow" });

    assert.equal(inits[0]?.headers, headers);
    assert.equal(inits[0]?.redirect, "follow");
  });

  it("keeps a redirect mode the caller chose", async () => {
    const { request, inits } = recordingFetch();

    await outboundFetch(request)("https://example.test/a", { redirect: "manual" });

    assert.equal(inits[0]?.redirect, "manual");
  });
});
