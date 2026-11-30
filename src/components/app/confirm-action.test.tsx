import assert from "node:assert/strict";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, it } from "vitest";

import { ConfirmAction } from "./confirm-action.js";

const NOOP = (): void => {};

function render(quiet?: boolean): string {
  return renderToStaticMarkup(
    <ConfirmAction
      label="Close"
      title="Close this session?"
      description="Nobody can send messages after it closes."
      confirmLabel="Close session"
      cancelLabel="Cancel"
      onConfirm={NOOP}
      {...(quiet === undefined ? {} : { quiet })}
    />,
  );
}

describe("ConfirmAction trigger weight", () => {
  it("is an outline button by default", () => {
    assert.match(render(), /data-variant="outline"[^>]*>Close<\/button>/u);
  });

  it("is a ghost button when quiet", () => {
    assert.match(render(true), /data-variant="ghost"[^>]*>Close<\/button>/u);
  });
});
