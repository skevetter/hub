import { expect, test } from "vitest";
import { double } from "./token-proof.js";

test("double returns twice the value", () => {
  expect(double(2)).toBe(4);
});
