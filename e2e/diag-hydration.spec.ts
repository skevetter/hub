import type { Page } from "@playwright/test";
import { test } from "./app.js";

const owner = { name: "Alice", email: "alice-diag@example.com", password: "alice-diag-password" };

function watch(page: Page, label: string, out: string[]) {
  page.on("console", (message) => {
    if (message.type() === "error" || message.type() === "warning") {
      out.push(`[${label}] console.${message.type()}: ${message.text()}`);
    }
  });
  page.on("pageerror", (error) => out.push(`[${label}] pageerror: ${error.message}`));
}

async function hardLoad(page: Page, url: string, label: string, out: string[]) {
  out.push(`=== ${label}: ${url}`);
  const response = await page.goto(url);
  const html = (await response?.text()) ?? "";
  const body = html.replace(/<script[\s\S]*?<\/script>/gu, "<script/>");
  out.push(
    `[${label}] server html (${String(html.length)} bytes, scripts stripped):\n${body.slice(0, 4000)}`,
  );
  await page.waitForLoadState("networkidle");
  await page.waitForTimeout(1500);
}

test("diagnose hydration errors on a first hard load", async ({ hub, page, browser }) => {
  const out: string[] = [];
  const origin = hub.primaryApplication().origin;
  const fresh = await browser.newContext({ viewport: { width: 1280, height: 800 } });
  const signedOut = await fresh.newPage();
  watch(signedOut, "signed-out", out);
  await hardLoad(signedOut, origin, "signed-out first load", out);
  const narrow = await browser.newContext({ viewport: { width: 320, height: 700 } });
  const narrowPage = await narrow.newPage();
  watch(narrowPage, "signed-out-320", out);
  await hardLoad(narrowPage, origin, "signed-out first load 320", out);

  await hub.signUpAs("owner", owner);
  await hub.createOrganization("owner", "Acme");
  const home = page.url();
  const second = await page.context().newPage();
  watch(second, "signed-in", out);
  await hardLoad(second, home, "signed-in first hard load of home", out);
  throw new Error(`HYDRATION DIAGNOSTIC REPORT\n${out.join("\n\n")}\nEND OF REPORT`);
});
