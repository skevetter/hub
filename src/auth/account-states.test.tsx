import { renderToStaticMarkup } from "react-dom/server";
import { expect, test } from "vitest";
import { FailedEntry } from "./account-states.js";

const noop = () => undefined;

test("a failed account read offers a retry and does not claim to be a sign-in screen", () => {
  const html = renderToStaticMarkup(
    <FailedEntry message="Try again in a moment." retrying={false} onRetry={noop} />,
  );
  expect(html).toContain("Paseo Hub could not load your account");
  expect(html).toContain("Try again in a moment.");
  expect(html).toMatch(/<button[^>]*>Try again<\/button>/u);
  expect(html).not.toContain("Sign in");
});

test("the retry button is disabled while the read is running again", () => {
  const html = renderToStaticMarkup(
    <FailedEntry message="Try again in a moment." retrying onRetry={noop} />,
  );
  expect(html).toMatch(/<button[^>]*disabled[^>]*>Retrying\.\.\.<\/button>/u);
});
