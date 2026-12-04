import { resolve } from "node:path";
import { expect, test, type Page } from "@playwright/test";
import { build } from "vite";

const ORIGIN = "https://fixture.test";
let bundled: Promise<string> | undefined;

function bundleFixture(): Promise<string> {
  bundled ??= buildFixture();
  return bundled;
}

async function buildFixture(): Promise<string> {
  const bundle = await build({
    configFile: false,
    logLevel: "silent",
    build: {
      write: false,
      rolldownOptions: {
        input: resolve("e2e/fixtures/state-in-render.tsx"),
        output: { codeSplitting: false },
      },
    },
    oxc: { jsx: { runtime: "automatic" } },
  });
  if (Array.isArray(bundle) || !("output" in bundle)) throw new Error("Expected a fixture bundle");
  const script = bundle.output.find((entry) => entry.type === "chunk");
  if (script === undefined || script.type !== "chunk") throw new Error("Missing fixture script");
  return script.code;
}

async function openFixture(page: Page, before?: () => Promise<void>): Promise<void> {
  await page.route(`${ORIGIN}/**`, (route) =>
    route.fulfill({ contentType: "text/html", body: '<div id="root"></div>' }),
  );
  await page.goto(`${ORIGIN}/`);
  await before?.();
  await page.addScriptTag({ type: "module", content: await bundleFixture() });
}

const value = (page: Page, label: string) => page.getByLabel(label, { exact: true });

test("a checklist choice stored by another tab does not rewrite the card on a later render", async ({
  page,
}) => {
  await openFixture(page, () =>
    page.evaluate(() => {
      localStorage.setItem("hub:fixture:member-a", "0");
      localStorage.setItem("hub:fixture:member-b", "1");
    }),
  );
  await expect(value(page, "Checklist open")).toHaveText("false");

  await page.evaluate(() => localStorage.setItem("hub:fixture:member-a", "1"));
  await page.getByRole("button", { name: "Rerender checklist" }).click();
  await expect(value(page, "Checklist renders")).toHaveText("1");
  await expect(value(page, "Checklist open")).toHaveText("false");

  await page.getByRole("button", { name: "Toggle checklist" }).click();
  await expect(value(page, "Checklist open")).toHaveText("true");
  expect(await page.evaluate(() => localStorage.getItem("hub:fixture:member-a"))).toBe("1");

  await page.getByRole("button", { name: "Toggle checklist" }).click();
  await page.getByRole("button", { name: "Switch member" }).click();
  await expect(value(page, "Checklist open")).toHaveText("true");
});

test("an invitation opens sign-up and a manual toggle survives later renders", async ({ page }) => {
  await openFixture(page);
  await expect(value(page, "Account mode")).toHaveText("signUp");

  await page.getByRole("button", { name: "Toggle account mode" }).click();
  await expect(value(page, "Account mode")).toHaveText("signIn");
  await page.getByRole("button", { name: "Rerender account" }).click();
  await expect(value(page, "Account renders")).toHaveText("1");
  await expect(value(page, "Account mode")).toHaveText("signIn");

  await page.getByRole("button", { name: "Next invitation" }).click();
  await expect(value(page, "Account mode")).toHaveText("signUp");
});

test("a sign-in request in the history state opens sign-in and a manual toggle survives renders", async ({
  page,
}) => {
  await openFixture(page, () =>
    page.evaluate(() => history.replaceState({ paseoInvitationMode: "sign-in" }, "")),
  );
  await expect(value(page, "Account mode")).toHaveText("signIn");

  await page.getByRole("button", { name: "Toggle account mode" }).click();
  await expect(value(page, "Account mode")).toHaveText("signUp");
  await page.getByRole("button", { name: "Rerender account" }).click();
  await expect(value(page, "Account renders")).toHaveText("1");
  await expect(value(page, "Account mode")).toHaveText("signUp");

  await page.getByRole("button", { name: "Next invitation" }).click();
  await expect(value(page, "Account mode")).toHaveText("signIn");
});

test("closing the API key dialog drops what was typed and reopening starts empty", async ({
  page,
}) => {
  await openFixture(page);
  const dialog = page.getByRole("region", { name: "API key dialog" });
  await dialog.getByRole("button", { name: "Toggle dialog" }).click();
  await dialog.getByLabel("Key name").fill("deploy-key");
  await dialog.getByRole("button", { name: "Add scope" }).click();
  await dialog.getByRole("button", { name: "Use signing" }).click();
  await dialog.getByRole("button", { name: "Rerender dialog" }).click();
  await expect(value(page, "Dialog renders")).toHaveText("1");
  await expect(dialog.getByLabel("Key name")).toHaveValue("deploy-key");
  await expect(value(page, "Key scopes")).toHaveText("events:send");
  await expect(value(page, "Key mode")).toHaveText("github");

  await dialog.getByRole("button", { name: "Toggle dialog" }).click();
  await expect(value(page, "Dialog open")).toHaveText("false");
  await dialog.getByRole("button", { name: "Toggle dialog" }).click();
  await expect(value(page, "Dialog open")).toHaveText("true");
  await expect(dialog.getByLabel("Key name")).toHaveValue("");
  await expect(value(page, "Key scopes")).toBeEmpty();
  await expect(value(page, "Key mode")).toHaveText("bearer");
});
