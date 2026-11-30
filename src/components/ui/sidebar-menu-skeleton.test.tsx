import assert from "node:assert/strict";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, it } from "vitest";
import { SidebarMenuSkeleton } from "./sidebar.js";

const widths = (markup: string) =>
  [...markup.matchAll(/--skeleton-width:\s*(\d+)%/gu)].map(([, value]) => Number(value));

describe("SidebarMenuSkeleton", () => {
  it("picks a width from 50 to 89 percent that is stable across renders", () => {
    const tree = (
      <div>
        <SidebarMenuSkeleton />
        <SidebarMenuSkeleton />
        <SidebarMenuSkeleton />
      </div>
    );
    const first = widths(renderToStaticMarkup(tree));
    assert.equal(first.length, 3);
    for (const width of first) assert.ok(width >= 50 && width <= 89, String(width));
    assert.deepEqual(widths(renderToStaticMarkup(tree)), first);
  });
});
