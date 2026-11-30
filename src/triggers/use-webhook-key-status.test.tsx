import assert from "node:assert/strict";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, describe, it, vi } from "vitest";
import { useWebhookKeyStatus } from "./use-webhook-key-status.js";

afterEach(() => vi.useRealTimers());

function Status({ revokedAt, expiresAt }: { revokedAt: string | null; expiresAt: string | null }) {
  return <span>{useWebhookKeyStatus({ revokedAt, expiresAt })}</span>;
}

const render = (revokedAt: string | null, expiresAt: string | null) =>
  renderToStaticMarkup(<Status revokedAt={revokedAt} expiresAt={expiresAt} />);

describe("useWebhookKeyStatus", () => {
  it("flips at the expiry instant, not at a minute boundary", () => {
    vi.useFakeTimers({ now: new Date("2026-11-16T12:00:30.000Z") });
    assert.match(render(null, "2026-11-16T12:00:30.001Z"), /expiring/u);
    assert.match(render(null, "2026-11-16T12:00:30.000Z"), /expired/u);
    vi.setSystemTime(new Date("2026-11-16T12:00:30.001Z"));
    assert.match(render(null, "2026-11-16T12:00:30.001Z"), /expired/u);
  });

  it("treats a zero-overlap rotation made mid-minute as expired at once", () => {
    vi.useFakeTimers({ now: new Date("2026-11-16T12:00:30.000Z") });
    assert.match(render(null, new Date().toISOString()), /expired/u);
  });

  it("keeps revoked and never-expiring keys fixed", () => {
    vi.useFakeTimers({ now: new Date("2026-11-16T12:00:30.000Z") });
    assert.match(render("2026-11-16T11:00:00.000Z", "2999-01-01T00:00:00.000Z"), /revoked/u);
    assert.match(render(null, null), /active/u);
  });
});
