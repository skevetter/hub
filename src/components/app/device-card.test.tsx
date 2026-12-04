import assert from "node:assert/strict";
import { renderToStaticMarkup } from "react-dom/server";
import { it } from "vitest";
import { DeviceCard, DeviceCardSkeleton } from "./device-card.js";

const details = [{ label: "Providers", value: "Claude, Codex" }];
const actions = <button type="button">Manage device</button>;

it("shows a device identity, state, last-seen time, facts, and actions", () => {
  const markup = renderToStaticMarkup(
    <DeviceCard
      name="build-studio"
      id="4e0b6391-8ff2-4c7e-b94c-f0ba48e4a11a"
      status="connected"
      lastSeenAt="2026-11-20T18:00:00.000Z"
      details={details}
      actions={actions}
    />,
  );
  const heading = /<h2[^>]*>/u.exec(markup)?.[0];
  assert.ok(heading);
  assert.doesNotMatch(heading, /\btext-(?:xs|sm|base|lg|xl|\d+xl)\b/u);
  assert.match(markup, /<h2[^>]*>[\s\S]*build-studio/u);
  assert.match(markup, /font-mono[^>]*>4e0b6391-8ff2-4c7e-b94c-f0ba48e4a11a/u);
  assert.match(markup, /Connected/u);
  assert.match(markup, /Last seen <time dateTime="2026-11-20T18:00:00.000Z"/u);
  assert.match(markup, /Claude, Codex/u);
  assert.match(markup, /Manage device/u);
});

it("shows when a connected device connected, not its last-seen time", () => {
  const markup = renderToStaticMarkup(
    <DeviceCard
      name="build-studio"
      id="4e0b6391-8ff2-4c7e-b94c-f0ba48e4a11a"
      status="connected"
      lastSeenAt="2026-11-20T18:00:00.000Z"
      connectedAt="2026-11-21T09:30:00.000Z"
      details={details}
    />,
  );
  assert.match(markup, /Connected <time dateTime="2026-11-21T09:30:00.000Z"/u);
  assert.doesNotMatch(markup, /Last seen/u);
});

it("shows the last-seen time for an offline device that has a connect time", () => {
  const markup = renderToStaticMarkup(
    <DeviceCard
      name="build-studio"
      id="4e0b6391-8ff2-4c7e-b94c-f0ba48e4a11a"
      status="offline"
      lastSeenAt="2026-11-20T18:00:00.000Z"
      connectedAt="2026-11-20T17:00:00.000Z"
      details={details}
    />,
  );
  assert.match(markup, /Last seen <time dateTime="2026-11-20T18:00:00.000Z"/u);
  assert.doesNotMatch(markup, /Connected <time/u);
});

it("shows the daemon version only when one is known", () => {
  const card = (version: string | null) =>
    renderToStaticMarkup(
      <DeviceCard
        name="build-studio"
        id="4e0b6391-8ff2-4c7e-b94c-f0ba48e4a11a"
        status="offline"
        lastSeenAt="2026-11-20T18:00:00.000Z"
        version={version}
        details={details}
      />,
    );
  assert.match(card("0.18.1"), /Paseo 0\.18\.1/u);
  assert.doesNotMatch(card(null), /Paseo /u);
});

it("says how an offline device last disconnected and never for a connected one", () => {
  const card = (status: "offline" | "connected", reason: string | null) =>
    renderToStaticMarkup(
      <DeviceCard
        name="build-studio"
        id="4e0b6391-8ff2-4c7e-b94c-f0ba48e4a11a"
        status={status}
        lastSeenAt="2026-11-20T18:00:00.000Z"
        closeCode={1006}
        closeReason={reason}
        details={details}
      />,
    );
  assert.match(card("offline", "peer"), /Disconnected: connection lost \(code 1006\)/u);
  assert.match(card("offline", "heartbeat timeout"), /Disconnected: no heartbeat \(code 1006\)/u);
  assert.match(
    card("offline", "handshake timeout"),
    /Disconnected: did not finish connecting \(code 1006\)/u,
  );
  assert.match(card("offline", "revoked"), /Disconnected: revoked \(code 1006\)/u);
  assert.doesNotMatch(card("connected", "heartbeat timeout"), /Disconnected/u);
});

it("falls back to the bare close code and omits the line without a recorded close", () => {
  const card = (closeCode: number | null, closeReason: string | null) =>
    renderToStaticMarkup(
      <DeviceCard
        name="build-studio"
        id="4e0b6391-8ff2-4c7e-b94c-f0ba48e4a11a"
        status="offline"
        lastSeenAt="2026-11-20T18:00:00.000Z"
        closeCode={closeCode}
        closeReason={closeReason}
        details={details}
      />,
    );
  assert.match(card(4999, null), /Disconnected: code 4999/u);
  assert.doesNotMatch(card(null, null), /Disconnected/u);
});

it("marks the card skeleton busy", () => {
  const markup = renderToStaticMarkup(<DeviceCardSkeleton detailCount={3} />);
  assert.match(markup, /aria-busy="true"/u);
});
