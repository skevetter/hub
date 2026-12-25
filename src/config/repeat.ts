import { z } from "zod";
import type { Expression } from "../workflows/expression.js";

/** The bounds of `repeat.max`: one pass is no loop, and ten is already a lot of agent runs. */
export const MIN_REPEAT_PASSES = 2;
export const MAX_REPEAT_PASSES = 10;
/** The most step executions one run can be made to take, counting every pass. */
export const MAX_STEP_EXECUTIONS = 60;

/** `repeat` as written, on the last step of the range to run again. */
export const AuthoredRepeatSchema = z
  .object({
    from: z.string().min(1),
    while: z.string().min(1),
    max: z.number().int().min(MIN_REPEAT_PASSES).max(MAX_REPEAT_PASSES),
    on_exhausted: z.enum(["fail", "continue"]).optional(),
  })
  .strict();

export type AuthoredRepeat = z.infer<typeof AuthoredRepeatSchema>;

export interface CompiledRepeat {
  from: string;
  while: Expression;
  max: number;
  onExhausted: "fail" | "continue";
}

export const CompiledRepeatSchema = z
  .object({
    from: z.string().min(1),
    while: z.custom<Expression>(
      (value) => typeof value === "object" && value !== null && "kind" in value,
    ),
    max: z.number().int().min(MIN_REPEAT_PASSES).max(MAX_REPEAT_PASSES),
    onExhausted: z.enum(["fail", "continue"]),
  })
  .strict();

/** The ordinals one `repeat` covers, both ends included. */
export interface RepeatRange {
  from: number;
  to: number;
  max: number;
}

/** Each range of a trigger, refusing one which starts after its step or shares a step. */
export function repeatRanges(
  steps: readonly { id: string; repeat?: { from: string; max: number } | undefined }[],
): RepeatRange[] {
  const ranges: RepeatRange[] = [];
  for (const [to, step] of steps.entries()) {
    const { repeat } = step;
    if (repeat === undefined) continue;
    const from = steps.findIndex((candidate) => candidate.id === repeat.from);
    if (from < 0 || from > to) {
      throw new RepeatRangeError(
        step.id,
        `repeat.from must name ${step.id} or an earlier step, not ${repeat.from}`,
      );
    }
    const previous = ranges.at(-1);
    if (previous !== undefined && from <= previous.to) {
      throw new RepeatRangeError(step.id, "repeat ranges cannot overlap or nest");
    }
    ranges.push({ from, to, max: repeat.max });
  }
  return ranges;
}

export class RepeatRangeError extends Error {
  constructor(
    readonly stepId: string,
    message: string,
  ) {
    super(message);
    this.name = "RepeatRangeError";
  }
}

export function rangeAt(ranges: readonly RepeatRange[], ordinal: number): RepeatRange | undefined {
  return ranges.find((range) => ordinal >= range.from && ordinal <= range.to);
}

export function stepExecutions(stepCount: number, ranges: readonly RepeatRange[]): number {
  return ranges.reduce(
    (total, { from, to, max }) => total + (to - from + 1) * (max - 1),
    stepCount,
  );
}
