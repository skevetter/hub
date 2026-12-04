import assert from "node:assert/strict";
import { it } from "vitest";
import { loadRoute } from "./test-utils/load-route.js";

it("limits referrers to same-origin requests so CSRF checks work over HTTP", async () => {
  const { router } = await loadRoute("/");
  const meta = router.state.matches[0]?.meta;

  assert.equal(meta?.find((entry) => entry?.name === "referrer")?.content, "same-origin");
});
