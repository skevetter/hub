import { renderToStaticMarkup } from "react-dom/server";
import { expect, test } from "vitest";
import { ShellFrame } from "../shell/shell-frame-skeleton.js";
import { AccountReadFailure, FailedEntry } from "./account-states.js";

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

const TRAIL = [{ label: "Home", to: "/o/acme/home" }];

function framed(retrying: boolean) {
  return renderToStaticMarkup(
    <ShellFrame trail={TRAIL} activeSection="home" loading={false}>
      <AccountReadFailure message="Try again in a moment." retrying={retrying} onRetry={noop} />
    </ShellFrame>,
  );
}

test("inside the dashboard frame the failure keeps the page's place and offers a retry", () => {
  const html = framed(false);
  expect(html).toContain("Paseo Hub could not load your account");
  expect(html).toContain("Try again in a moment.");
  expect(html).toMatch(/<button[^>]*>Try again<\/button>/u);
  expect(html).toContain('aria-current="page"');
  expect(html).not.toContain("aria-busy");
  expect(html).not.toContain("Sign in");
});

test("inside the frame the retry is disabled while the read runs again", () => {
  expect(framed(true)).toMatch(/<button[^>]*disabled[^>]*>Retrying\.\.\.<\/button>/u);
});

test("the retry button is disabled while the read is running again", () => {
  const html = renderToStaticMarkup(
    <FailedEntry message="Try again in a moment." retrying onRetry={noop} />,
  );
  expect(html).toMatch(/<button[^>]*disabled[^>]*>Retrying\.\.\.<\/button>/u);
});
