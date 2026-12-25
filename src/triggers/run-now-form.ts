import type { InvocationInputType } from "./invocation.js";

export type InputValue = string | number | boolean;

export interface RunNowInput {
  name: string;
  type: InvocationInputType;
  required: boolean;
  default?: InputValue;
  choices?: InputValue[];
}

/** What Run now asks for before it starts a run of a trigger that declares inputs. */
export interface RunNowForm {
  inputs: RunNowInput[];
  /** True when a step reads `paseo.prompt`. */
  prompt: boolean;
}

/** What each control holds: text for text, number and choice controls, a flag for a checkbox. */
export type RunNowValues = Readonly<Record<string, string | boolean>>;

export type RunNowPayload = Readonly<Record<string, InputValue>>;

export function initialValues(form: RunNowForm, last?: RunNowPayload): RunNowValues {
  return Object.fromEntries(
    form.inputs.map((input): [string, string | boolean] => {
      const value = last?.[input.name] ?? input.default;
      if (input.type === "boolean") return [input.name, value === true];
      return [input.name, value === undefined ? "" : String(value)];
    }),
  );
}

/** What is wrong before anything is sent, by input name. */
export function formErrors(form: RunNowForm, values: RunNowValues): Record<string, string> {
  const errors: Record<string, string> = {};
  for (const input of form.inputs) {
    const value = values[input.name];
    if (typeof value !== "string") continue;
    if (value.trim() === "") {
      if (input.required && input.default === undefined) errors[input.name] = "Enter a value.";
    } else if (input.type === "number" && !Number.isFinite(Number(value))) {
      errors[input.name] = "Enter a number.";
    }
  }
  return errors;
}

/** An empty control is left out, so the server applies the input's default. */
export function inputPayload(form: RunNowForm, values: RunNowValues): RunNowPayload {
  const payload: Record<string, InputValue> = {};
  for (const input of form.inputs) {
    const value = values[input.name];
    if (typeof value === "boolean") {
      // An optional flag nobody ticked stays absent unless it has a default to replace.
      if (value || input.required || input.default !== undefined) payload[input.name] = value;
    } else if (value !== undefined && value.trim() !== "") {
      payload[input.name] = chosenValue(input, value);
    }
  }
  return payload;
}

function chosenValue({ type, choices }: RunNowInput, value: string): InputValue {
  const choice = choices?.find((candidate) => String(candidate) === value);
  if (choice !== undefined) return choice;
  return type === "number" ? Number(value) : value;
}

/** Splits the server's refusal into what belongs to a field and what belongs to the dialog. */
export function rejectionErrors(
  form: RunNowForm,
  issues: readonly { path: readonly (string | number)[]; message: string }[],
) {
  const fields: Record<string, string> = {};
  const other: string[] = [];
  for (const { path, message } of issues) {
    const name = path[0] === "input" ? path[1] : undefined;
    if (name !== undefined && form.inputs.some((input) => input.name === name)) {
      fields[name] = message;
    } else if (name === "message" && form.prompt) {
      fields["message"] = message;
    } else other.push(message);
  }
  return { fields, other };
}

const STORAGE = "hub.run-now.";

/** The inputs this browser last started the trigger with. The prompt is never kept. */
export function readLastValues(triggerId: string): RunNowPayload | undefined {
  try {
    const stored: unknown = JSON.parse(localStorage.getItem(STORAGE + triggerId) ?? "null");
    if (typeof stored !== "object" || stored === null || Array.isArray(stored)) return undefined;
    const values = Object.entries(stored).filter((entry): entry is [string, InputValue] =>
      ["string", "number", "boolean"].includes(typeof entry[1]),
    );
    return values.length === 0 ? undefined : Object.fromEntries(values);
  } catch {
    return undefined;
  }
}

export function keepLastValues(triggerId: string, payload: RunNowPayload): void {
  try {
    localStorage.setItem(STORAGE + triggerId, JSON.stringify(payload));
  } catch {
    // Without storage there are no last values to offer.
  }
}
