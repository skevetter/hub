import assert from "node:assert/strict";
import test from "node:test";
import { countMembers, growth } from "./check-database-members.mjs";

test("members are counted once per name, and an extends counts", () => {
  const source = `
    interface Database extends Other {
      readonly alerts: unknown;
      find(id: string): void;
      find(id: number): void;
    }`;
  assert.equal(countMembers(source, "Database"), 3);
});

test("only growth past the limit fails", () => {
  assert.deepEqual(growth({ Database: 3 }, { Database: 4 }), []);
  assert.match(growth({ Database: 5 }, { Database: 4 })[0], /^Database has 5 members/u);
});
