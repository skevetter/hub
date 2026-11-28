import assert from "node:assert/strict";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, it } from "vitest";
import { CheckboxField } from "./checkbox-field.js";

const labelClasses = (markup: string) =>
  /<label[^>]*class="([^"]*)"/u.exec(markup)?.[1]?.split(" ") ?? [];

describe("checkbox phone hit area", () => {
  it("makes the label a 44 px row on a phone and keeps the 16 px box", () => {
    const markup = renderToStaticMarkup(<CheckboxField id="enabled" label="Enabled" />);
    assert.ok(labelClasses(markup).includes("max-md:py-3"));
    assert.match(markup, /<span class="relative grid size-4 shrink-0">/u);
    assert.doesNotMatch(markup, /max-md:size-11/u);
  });
});
