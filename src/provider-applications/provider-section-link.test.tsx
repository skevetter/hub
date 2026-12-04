import assert from "node:assert/strict";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, it } from "vitest";
import { Segment } from "./provider-section.js";

const PORTAL_LINK = {
  kind: "link",
  value: "Create a Slack app",
  href: "https://api.slack.com/apps",
} as const;

describe("provider guide step segments", () => {
  it("tells a screen reader that a portal link opens a new tab, after the visible text", () => {
    const markup = renderToStaticMarkup(<Segment segment={PORTAL_LINK} />);

    assert.match(markup, /href="https:\/\/api\.slack\.com\/apps"/u);
    assert.match(markup, /target="_blank"/u);
    assert.match(
      markup,
      /Create a Slack app.*<span class="sr-only"> \(opens in a new tab\)<\/span><\/a>/u,
    );
  });

  it("adds the hint to links only", () => {
    for (const segment of [
      { kind: "text", value: "Open the portal" },
      { kind: "term", value: "Permissions" },
    ] as const) {
      assert.doesNotMatch(renderToStaticMarkup(<Segment segment={segment} />), /new tab/u);
    }
  });
});
