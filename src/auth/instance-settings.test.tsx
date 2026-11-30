import { renderToStaticMarkup } from "react-dom/server";
import { expect, it } from "vitest";
import { InstanceRefusal } from "./instance-settings.js";

it("refuses a member as a notice, naming the section and who can help", () => {
  const apps = renderToStaticMarkup(<InstanceRefusal section="Apps" slug="acme" />);
  expect(apps).toContain("Only an instance operator can view app setup.");
  expect(apps).toContain("Ask the person who runs this Hub");

  const operator = renderToStaticMarkup(<InstanceRefusal section="Operator" slug="acme" />);
  expect(operator).toContain("You don&#x27;t have operator access.");

  for (const html of [apps, operator]) {
    expect(html).toContain('href="/o/acme/home"');
    expect(html).not.toContain('role="alert"');
    expect(html).not.toContain("Retry");
  }
});
