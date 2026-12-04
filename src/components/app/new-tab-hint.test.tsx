import assert from "node:assert/strict";
import { renderToStaticMarkup } from "react-dom/server";
import { it } from "vitest";
import { NewTabHint } from "./new-tab-hint.js";

it("says the link opens a new tab, to assistive technology only", () => {
  const markup = renderToStaticMarkup(<NewTabHint />);

  assert.match(markup, /class="sr-only"/u);
  assert.match(markup, / \(opens in a new tab\)</u);
});
