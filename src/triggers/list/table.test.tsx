import assert from "node:assert/strict";
import { describe, it } from "vitest";
import { triggerListAnnouncement } from "./table.js";

describe("triggerListAnnouncement", () => {
  it("uses the state filter labels", () => {
    assert.equal(
      triggerListAnnouncement({ state: "enabled" }, 15, "3 triggers"),
      "3 triggers. Rows per page 15. State On",
    );
    assert.equal(
      triggerListAnnouncement({ state: "disabled" }, 15, "3 triggers"),
      "3 triggers. Rows per page 15. State Off",
    );
  });
});
