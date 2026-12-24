import { describe, expect, it } from "vitest";
import { loadYaml } from "./yaml.js";

describe("loadYaml", () => {
  it("applies merge keys", () => {
    expect(loadYaml("base: &base { a: 1 }\nchild: { <<: *base, b: 2 }\n")).toEqual({
      base: { a: 1 },
      child: { a: 1, b: 2 },
    });
  });

  it("keeps dates and yes/no as written", () => {
    expect(loadYaml("at: 2026-01-02\nflag: yes\n")).toEqual({ at: "2026-01-02", flag: "yes" });
  });

  it("reads an empty or comment-only file as undefined", () => {
    expect(loadYaml("")).toBeUndefined();
    expect(loadYaml("# nothing yet\n")).toBeUndefined();
  });

  it("rejects more than one document", () => {
    expect(() => loadYaml("a: 1\n---\nb: 2\n")).toThrow("single YAML document");
  });
});
