import { AxeBuilder } from "@axe-core/playwright";
import { expect, type Page } from "@playwright/test";

/** An aria-label that replaces visible text must still contain it, so voice control can say what it reads. */
export async function expectLabelsContainVisibleText(page: Page) {
  const results = await new AxeBuilder({ page })
    .withRules(["label-content-name-mismatch"])
    .analyze();
  expect(
    results.violations.flatMap(({ nodes }) => nodes.map(({ target, html }) => ({ target, html }))),
  ).toEqual([]);
}
