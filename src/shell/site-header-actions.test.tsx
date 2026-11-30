import assert from "node:assert/strict";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, it } from "vitest";
import {
  SiteHeaderActions,
  SiteHeaderActionsProvider,
  SiteHeaderActionsTarget,
} from "./site-header-actions.js";

describe("site header actions", () => {
  it("renders the target and leaves the controls for the client to portal in", () => {
    const markup = renderToStaticMarkup(
      <SiteHeaderActionsProvider>
        <SiteHeaderActionsTarget />
        <SiteHeaderActions>
          <button type="button">Save</button>
        </SiteHeaderActions>
      </SiteHeaderActionsProvider>,
    );
    assert.match(markup, /sm:flex/u);
    assert.ok(!markup.includes("Save"));
  });

  it("renders nothing without a provider", () => {
    assert.equal(
      renderToStaticMarkup(
        <SiteHeaderActions>
          <span>Save</span>
        </SiteHeaderActions>,
      ),
      "",
    );
  });

  it("requires a provider for the target", () => {
    assert.throws(() => renderToStaticMarkup(<SiteHeaderActionsTarget />), /provider/u);
  });
});
