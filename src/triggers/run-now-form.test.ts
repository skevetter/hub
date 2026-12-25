import { describe, expect, it } from "vitest";
import {
  formErrors,
  initialValues,
  inputPayload,
  rejectionErrors,
  type RunNowForm,
} from "./run-now-form.js";

const form: RunNowForm = {
  prompt: true,
  inputs: [
    { name: "repo", type: "string", required: true },
    { name: "depth", type: "number", required: false, default: 2 },
    { name: "dry", type: "boolean", required: false },
    { name: "level", type: "number", required: false, choices: [1, 2] },
  ],
};

describe("the Run now form", () => {
  it("fills the declared defaults, and prefers the last values", () => {
    expect(initialValues(form)).toEqual({ repo: "", depth: "2", dry: false, level: "" });
    expect(initialValues(form, { repo: "hub", dry: true })).toEqual({
      repo: "hub",
      depth: "2",
      dry: true,
      level: "",
    });
  });

  it("refuses a missing required value and a number that is not one", () => {
    expect(formErrors(form, { repo: " ", depth: "two", dry: false, level: "" })).toEqual({
      repo: "Enter a value.",
      depth: "Enter a number.",
    });
    expect(formErrors(form, { repo: "hub", depth: "", dry: false, level: "" })).toEqual({});
  });

  it("sends typed values and leaves out what was not set", () => {
    expect(inputPayload(form, { repo: "hub", depth: "", dry: false, level: "2" })).toEqual({
      repo: "hub",
      level: 2,
    });
    expect(inputPayload(form, { repo: "hub", depth: "3.5", dry: true, level: "" })).toEqual({
      repo: "hub",
      depth: 3.5,
      dry: true,
    });
  });

  it("puts a server refusal on its field, and the rest on the dialog", () => {
    expect(
      rejectionErrors(form, [
        { path: ["input", "repo"], message: "required input repo is missing" },
        { path: ["input"], message: "too large" },
      ]),
    ).toEqual({ fields: { repo: "required input repo is missing" }, other: ["too large"] });
  });
});
