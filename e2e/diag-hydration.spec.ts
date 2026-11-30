import type { BrowserContext, Page } from "@playwright/test";
import { test } from "./app.js";

const owner = { name: "Alice", email: "alice-diag@example.com", password: "alice-diag-password" };

async function loadOnce(options: {
  context: BrowserContext;
  url: string;
  label: string;
  throttle: number;
  out: string[];
}) {
  const { context, url, label, throttle, out } = options;
  const page: Page = await context.newPage();
  const seen: string[] = [];
  page.on("console", (message) => {
    if (message.type() === "error" || message.type() === "warning") {
      seen.push(`console.${message.type()}: ${message.text()}`);
    }
  });
  page.on("pageerror", (error) => seen.push(`pageerror: ${error.message}`));
  if (throttle > 1) {
    const session = await context.newCDPSession(page);
    await session.send("Emulation.setCPUThrottlingRate", { rate: throttle });
  }
  await page.goto(url);
  await page.waitForLoadState("networkidle");
  await page.waitForTimeout(800);
  await page.close();
  if (seen.length > 0) out.push(`[${label}] ${seen.join("\n  ")}`);
}

test("diagnose hydration errors on repeated first hard loads", async ({ hub, page, browser }) => {
  test.setTimeout(600_000);
  const out: string[] = [];
  const counts: Record<string, number> = {};
  const origin = hub.primaryApplication().origin;
  await hub.signUpAs("owner", owner);
  await hub.createOrganization("owner", "Acme");
  const home = page.url();
  for (const throttle of [1, 6]) {
    for (let run = 0; run < 12; run += 1) {
      const outContext = await browser.newContext({ viewport: { width: 1280, height: 800 } });
      await loadOnce({
        context: outContext,
        url: origin,
        label: `signed-out x${String(throttle)} run ${String(run)}`,
        throttle,
        out,
      });
      await outContext.close();
      await loadOnce({
        context: page.context(),
        url: home,
        label: `signed-in x${String(throttle)} run ${String(run)}`,
        throttle,
        out,
      });
      counts[`x${String(throttle)}`] = run + 1;
    }
  }
  throw new Error(
    `HYDRATION DIAGNOSTIC REPORT\nloads per mode: ${JSON.stringify(counts)} (each is one signed-out and one signed-in load)\nmessages: ${String(out.length)}\n${out.join("\n\n")}\nEND OF REPORT`,
  );
});
