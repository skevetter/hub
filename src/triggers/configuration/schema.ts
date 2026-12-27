import { AuthoredRepeatSchema } from "../../config/repeat.js";
import { AuthoredRetrySchema } from "../../config/retry.js";
import { REVIEW_STATES } from "../github/review-states.js";
import { WORKFLOW_CONCLUSIONS } from "../github/workflow-conclusions.js";
import { RecurrenceSchema } from "../schedule/recurrence.js";
import { z } from "zod";
import { IntegrationToolGrantsSchema } from "../../integration-tools/grants.js";
import { ContinuationSchema } from "../continuation.js";
import { canonicalJson, isBoundedJson } from "./canonical-json.js";
import { hasProgressDestination, PROGRESS_DESTINATION_REQUIRED } from "../progress-events.js";
import {
  eventDefinition,
  isEditorEvent,
  NOTIFICATION_FILTER_KEYS,
  NOTIFICATION_FROM_USERS_MESSAGE,
  replyMessageError,
} from "./events.js";
import { AuthoredGitHubAuthoritySchema } from "../../config/github-authority.js";
import {
  MAX_APPROVAL_MESSAGE_LENGTH,
  MAX_WAIT_WORKFLOWS,
  parseDurationMs,
} from "../../config/compiler.js";
import { ConcurrencySchema } from "../../config/concurrency.js";
import { LimitsSchema } from "../../config/limits.js";
import { McpServersSchema } from "../../config/mcp-servers.js";
import { leftoverPlaceholder } from "../../services/placeholders.js";
import { unfilledTemplatePlaceholder } from "./workflow-templates.js";
import { DEFAULT_REQUEST_MAX_RUNTIME, HttpRequestSchema } from "../../config/request-step.js";
import { NOTIFY_MAX_RUNTIME, NotifySchema } from "../../config/notify-step.js";

type JsonPrimitive = string | number | boolean | null;
type JsonValue = JsonPrimitive | JsonValue[] | { [key: string]: JsonValue };

const WorktreeTargetSchema = z.discriminatedUnion("mode", [
  z.object({
    mode: z.literal("branch-off"),
    newBranch: z.string().min(1),
    base: z.string().min(1).optional(),
  }),
  z.object({ mode: z.literal("checkout-branch"), branch: z.string().min(1) }),
  z.object({
    mode: z.literal("checkout-pr"),
    prNumber: z.number().int().positive(),
  }),
]);

/** A trigger or choice name: the document's own alphabet, shared with the form that writes one. */
export const IDENTIFIER = /^[a-z][a-z0-9_-]*$/u;
const EVENT_NAME = /^[a-z][a-z0-9_-]*\.[a-z][a-z0-9_-]*$/u;
const CONNECTION_SLUG = /^[a-z0-9]+(?:-[a-z0-9]+)*$/u;
const InputValueSchema = z.union([z.string(), z.number(), z.boolean()]);

export const TriggerInputSchema = z
  .object({
    type: z.enum(["string", "number", "boolean"]),
    required: z.boolean().optional(),
    default: InputValueSchema.optional(),
    choices: z.array(InputValueSchema).min(1).optional(),
  })
  .strict();

export const TriggerFilterSchema = z
  .object({
    pattern: z.string().optional(),
    contains: z.string().optional(),
    /** GitHub text which makes an event ineligible, such as a command another trigger owns. */
    exclude_contains: z.string().optional(),
    label: z.string().min(1).optional(),
    labels: z.array(z.string().min(1)).min(1).optional(),
    repo: z.string().min(1).optional(),
    reason: z.string().min(1).optional(),
    /** GitHub workflow run results which may start a run. */
    conclusions: z.array(z.enum(WORKFLOW_CONCLUSIONS)).min(1).optional(),
    branches: z.array(z.string().min(1)).min(1).optional(),
    workflows: z.array(z.string().min(1)).min(1).optional(),
    /** Stops a branch that keeps failing from starting run after run. */
    max_consecutive_failures: z.number().int().positive().max(50).optional(),
    include_failed_logs: z.boolean().optional(),
    report_on_failure: z.boolean().optional(),
    number: z.number().int().positive().optional(),
    /** GitHub pull request review states which may start a run. */
    review_states: z.array(z.enum(REVIEW_STATES)).min(1).optional(),
    guild: z.string().min(1).optional(),
    workspace: z.string().min(1).optional(),
    project: z.string().min(1).optional(),
    states: z.array(z.string().min(1)).min(1).optional(),
    exclude_labels: z.array(z.string().min(1)).min(1).optional(),
    assignees: z.array(z.string().min(1)).min(1).optional(),
    channels: z.array(z.string().min(1)).optional(),
    from_users: z.array(z.string().min(1)).optional(),
    inputs: z.record(z.string(), InputValueSchema).optional(),
  })
  .strict();

const TriggerEventSchema = z
  .object({
    recurrence: RecurrenceSchema.optional(),
    connection: z.string().regex(CONNECTION_SLUG).optional(),
    filters: TriggerFilterSchema.optional(),
  })
  .strict();

const TriggerAgentSchema = z
  .object({
    provider: z.string().min(1),
    model: z.string().min(1).optional(),
    mode: z.string().min(1).optional(),
    thinkingOptionId: z.string().min(1).optional(),
    options: z
      .record(
        z.string(),
        z.custom<JsonValue>(isBoundedJson, "must be a finite value that does not refer to itself"),
      )
      .optional(),
  })
  .strict();

const TriggerAgentSelectionSchema = z.union(
  [
    TriggerAgentSchema,
    z
      .object({
        select: z.string().min(1),
        choices: z.record(z.string().regex(IDENTIFIER), TriggerAgentSchema),
      })
      .strict(),
  ],
  {
    error:
      "An agent is { provider, ... } or { select, choices }. Its options must be finite values that do not refer to themselves.",
  },
);

export const MAX_TARGET_DAEMONS = 5;

/** One daemon, or several in order of preference: a step runs on the first that is available. */
const TargetDaemonSchema = z
  .union([z.string().min(1), z.array(z.string().min(1)).min(2).max(MAX_TARGET_DAEMONS)], {
    error: `A daemon is a name, or a list of 2 to ${MAX_TARGET_DAEMONS} different names.`,
  })
  .refine((daemon) => typeof daemon === "string" || new Set(daemon).size === daemon.length, {
    error: "A daemon can be listed only once.",
  });

const TriggerTargetSchema = z
  .object({
    daemon: TargetDaemonSchema,
    cwd: z.string().min(1),
    worktree: WorktreeTargetSchema.optional(),
  })
  .strict();

const TriggerOutputSchema = z
  .object({
    max: z.number().int().positive().optional(),
    required: z.boolean().optional(),
  })
  .strict();

const DEFAULT_IDLE_TIMEOUT = "10m";

/** An unwritten idle limit is never longer than the written time limit. */
function withIdleDefault(value: object): object {
  if ("idle_timeout" in value || !("max_runtime" in value)) return value;
  const { max_runtime: max } = value;
  if (typeof max !== "string") return value;
  try {
    const shorter = parseDurationMs(max, "") < parseDurationMs(DEFAULT_IDLE_TIMEOUT, "");
    return shorter ? { ...value, idle_timeout: max } : value;
  } catch {
    // The compiler refuses the duration, and names the field.
    return value;
  }
}

const TriggerAgentRunSchema = z
  .object({
    target: TriggerTargetSchema,
    agent: TriggerAgentSelectionSchema,
    continuation: ContinuationSchema.default({ mode: "conversation" }),
    /** Workspace title template: literal text plus `${{ paseo.execution.id }}`. */
    title: z.string().min(1).optional(),
    prompt: z.string().min(1),
    max_runtime: z.string().min(1).default("2h"),
    idle_timeout: z.string().min(1).default(DEFAULT_IDLE_TIMEOUT),
    startup_timeout: z.string().min(1).optional(),
    env: z.record(z.string().min(1), z.string()).optional(),
    github: AuthoredGitHubAuthoritySchema.optional(),
    /** Other MCP servers the agent is launched with, beside Hub's own tools. */
    mcp_servers: McpServersSchema.optional(),
    tools: IntegrationToolGrantsSchema.optional(),
    output: z
      .object({ schema: z.record(z.string(), z.unknown()) })
      .strict()
      .optional(),
    outputs: z.record(z.string().regex(EVENT_NAME), TriggerOutputSchema).optional(),
    auto_archive: z.boolean().default(true),
    background: z.boolean().default(false),
    /** Count a finished agent turn as done when the agent never calls finish_execution. */
    complete_on_turn_end: z.boolean().optional(),
  })
  .strict();

export const DEFAULT_SCRIPT_MAX_RUNTIME = "10m";

const TriggerScriptRunSchema = z
  .object({
    target: z.object({ daemon: TargetDaemonSchema, cwd: z.string().min(1) }).strict(),
    /** The script text `/bin/sh -c` runs. It is literal: event data arrives in HUB_EVENT_JSON. */
    script: z.string().refine((script) => script.trim().length > 0, "script must not be blank"),
    /** A short-lived token the script reads from `GH_TOKEN`. */
    github: AuthoredGitHubAuthoritySchema.optional(),
    max_runtime: z.string().min(1).default(DEFAULT_SCRIPT_MAX_RUNTIME),
  })
  .strict();

/** A step of a multi-step trigger: the run's fields without target, plus an id and a condition. */
const StepIdentitySchema = {
  id: z.string().regex(IDENTIFIER),
  /** Skips the step when it evaluates to false. May read `steps.<id>.outputs` of earlier steps. */
  if: z.string().min(1).optional(),
  /** On the last step of a range: runs the range again while the condition holds. */
  repeat: AuthoredRepeatSchema.optional(),
};

/** Continuation is opt-in per step: a step without one starts a new agent. */
/** For a step which starts an agent, a script or a request: a wait has nothing to try again. */
const StepRetrySchema = {
  /** Tries a failed step again, for a passing reason unless `on: any`. */
  retry: AuthoredRetrySchema.optional(),
};

const TriggerAgentStepSchema = TriggerAgentRunSchema.omit({
  target: true,
}).extend({
  ...StepIdentitySchema,
  ...StepRetrySchema,
  continuation: ContinuationSchema.optional(),
});

const TriggerScriptStepSchema = TriggerScriptRunSchema.omit({
  target: true,
}).extend({ ...StepIdentitySchema, ...StepRetrySchema });

const TriggerRequestStepSchema = z
  .object({
    ...StepIdentitySchema,
    ...StepRetrySchema,
    request: HttpRequestSchema,
    github: AuthoredGitHubAuthoritySchema.optional(),
    max_runtime: z.string().min(1).default(DEFAULT_REQUEST_MAX_RUNTIME),
  })
  .strict();

/** Sends a message to the trigger's alert destination. Nothing about it is retried or timed. */
const TriggerNotifyStepSchema = z.object({ ...StepIdentitySchema, notify: NotifySchema }).strict();

export const DEFAULT_APPROVAL_MAX_RUNTIME = "24h";
export const DEFAULT_CHECKS_MAX_RUNTIME = "1h";

const TriggerGitHubChecksSchema = z
  .object({
    connection: z.string().min(1),
    repo: z.string().min(1),
    ref: z.string().min(1),
    workflows: z.array(z.string().min(1)).min(1).max(MAX_WAIT_WORKFLOWS).optional(),
    poll: z.string().min(1).optional(),
  })
  .strict();

const TriggerWaitSchema = z
  .object({
    approval: z
      .object({
        message: z.string().min(1).max(MAX_APPROVAL_MESSAGE_LENGTH).optional(),
      })
      .strict()
      .optional(),
    delay: z.string().min(1).optional(),
    github_checks: TriggerGitHubChecksSchema.optional(),
  })
  .strict()
  .refine((wait) => Object.values(wait).filter((kind) => kind !== undefined).length === 1, {
    message: "wait needs exactly one of approval, delay or github_checks.",
  });

/** A step that holds the run for a person, for a time, or for CI. It runs nothing. */
const TriggerWaitStepSchema = z
  .object({
    ...StepIdentitySchema,
    wait: TriggerWaitSchema,
    max_runtime: z.string().min(1).optional(),
  })
  .strict()
  .superRefine((step, context) => {
    if (step.wait.delay !== undefined && step.max_runtime !== undefined) {
      context.addIssue({
        code: "custom",
        path: ["max_runtime"],
        message: "max_runtime does not apply to a delay. The delay is how long the step takes.",
      });
    }
  });

/** The most steps one trigger may have. It bounds a run's size and its step table. */
export const MAX_TRIGGER_STEPS = 20;

export type TriggerAgentRun = z.infer<typeof TriggerAgentRunSchema>;
export type TriggerScriptRun = z.infer<typeof TriggerScriptRunSchema>;
export type TriggerRun = TriggerAgentRun | TriggerScriptRun;
export type TriggerAgentStep = z.infer<typeof TriggerAgentStepSchema>;
export type TriggerScriptStep = z.infer<typeof TriggerScriptStepSchema>;
export type TriggerRequestStep = z.infer<typeof TriggerRequestStepSchema>;
export type TriggerWaitStep = z.infer<typeof TriggerWaitStepSchema>;
export type TriggerNotifyStep = z.infer<typeof TriggerNotifyStepSchema>;
export type TriggerStep =
  | TriggerAgentStep
  | TriggerScriptStep
  | TriggerRequestStep
  | TriggerNotifyStep
  | TriggerWaitStep;
export type TriggerTarget = z.infer<typeof TriggerTargetSchema>;

export function isScriptStep(step: TriggerStep): step is TriggerScriptStep {
  return "script" in step;
}

export function isRequestStep(step: TriggerStep): step is TriggerRequestStep {
  return "request" in step;
}

export function isNotifyStep(step: TriggerStep): step is TriggerNotifyStep {
  return "notify" in step;
}

export function isWaitStep(step: TriggerStep): step is TriggerWaitStep {
  return "wait" in step;
}

export function isAgentStep(step: TriggerStep): step is TriggerAgentStep {
  return !isScriptStep(step) && !isRequestStep(step) && !isNotifyStep(step) && !isWaitStep(step);
}

/** How long a step may take: its `max_runtime`, or for a wait the time it waits. */
export function stepMaxRuntime(step: TriggerStep): string {
  if (isNotifyStep(step)) return NOTIFY_MAX_RUNTIME;
  if (!isWaitStep(step)) return step.max_runtime;
  const byDefault =
    step.wait.github_checks === undefined
      ? DEFAULT_APPROVAL_MAX_RUNTIME
      : DEFAULT_CHECKS_MAX_RUNTIME;
  return step.wait.delay ?? step.max_runtime ?? byDefault;
}

export function isScriptRun(run: TriggerRun): run is TriggerScriptRun {
  return "script" in run;
}

/** The run as an agent run, for code that is only ever given one. */
export function agentRun(run: TriggerRun): TriggerAgentRun {
  if (isScriptRun(run)) throw new Error("expected an agent run");
  return run;
}

const TWO_TRIGGERS = "To do both, use two triggers on the same event.";

/** Why each agent-only option has no meaning for a script, so the author is told what to do instead. */
const SCRIPT_REJECTED_OPTIONS: Readonly<Record<string, string>> = {
  agent: `agent does not apply to a script. A trigger runs an agent prompt or a script. ${TWO_TRIGGERS}`,
  prompt: `prompt does not apply to a script. A trigger runs an agent prompt or a script. ${TWO_TRIGGERS}`,
  continuation:
    "continuation does not apply to a script. It has no agent conversation to continue.",
  output: "output does not apply to a script. Hub records the exit code and the output tail.",
  outputs: "outputs does not apply to a script. Hub records the exit code and the output tail.",
  mcp_servers: "mcp_servers does not apply to a script. It starts no agent.",
  tools: "tools does not apply to a script. It starts no agent.",
  env: "env does not apply to a script. It inherits the daemon's environment and reads the event from HUB_EVENT_JSON. Set other variables inside the script.",
  idle_timeout: "idle_timeout does not apply to a script. Use max_runtime.",
  startup_timeout: "startup_timeout does not apply to a script. Use max_runtime.",
  title: "title does not apply to a script. It creates no workspace.",
  background: "background does not apply to a script. It creates no workspace.",
  auto_archive: "auto_archive does not apply to a script. It creates no workspace.",
  complete_on_turn_end: "complete_on_turn_end does not apply to a script. It has no agent turn.",
};

/**
 * `run` is one of two shapes, chosen by the `script` key, so each reports its own field errors
 * instead of a union's "Invalid input".
 */
const TriggerRunSchema = z.unknown().transform((value, context): TriggerRun => {
  const issue = (path: (string | number)[], message: string) =>
    context.addIssue({ code: "custom", path, message });
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    issue([], "run must be an object with a target and an action: agent and prompt, or script.");
    return z.NEVER;
  }
  if ("wait" in value) {
    issue(["wait"], "A wait is a step. Write it under steps, with a top-level target.");
    return z.NEVER;
  }
  if ("notify" in value) {
    issue(["notify"], "A notify is a step. Write it under steps, with a top-level target.");
    return z.NEVER;
  }
  if ("request" in value) {
    issue(["request"], "A request is a step. Write it under steps, with a top-level target.");
    return z.NEVER;
  }
  return "script" in value ? parseScriptRun(value, issue) : parseAgentRun(value, issue);
});

type RunIssue = (path: (string | number)[], message: string) => void;

function parseAgentRun(value: object, issue: RunIssue): TriggerRun {
  if (!("agent" in value) && !("prompt" in value)) {
    issue([], "run needs an action: agent with prompt, or script.");
    return z.NEVER;
  }
  return readRunResult(TriggerAgentRunSchema.safeParse(withIdleDefault(value)), issue);
}

function parseScriptRun(value: object, issue: RunIssue): TriggerRun {
  const refused = refuseAgentOptions(value, issue);
  const target: unknown = "target" in value ? value.target : undefined;
  const worktree = typeof target === "object" && target !== null && "worktree" in target;
  if (worktree) {
    issue(
      ["target", "worktree"],
      "worktree does not apply to a script. It runs in the working directory as it is.",
    );
  }
  if (refused || worktree) return z.NEVER;
  return readRunResult(TriggerScriptRunSchema.safeParse(value), issue);
}

function refuseAgentOptions(value: object, issue: RunIssue): boolean {
  const refused = Object.entries(SCRIPT_REJECTED_OPTIONS).filter(([key]) => key in value);
  for (const [key, message] of refused) issue([key], message);
  return refused.length > 0;
}

const STEP_TARGET_MESSAGE =
  "target is set once for all steps. Put it at the top level of the document, next to steps.";

/**
 * A step is an agent step or a script step, chosen by the `script` key like `run`, but it never
 * carries a target: every step shares the document's.
 */
const TriggerStepSchema = z.unknown().transform((value, context): TriggerStep => {
  const issue: RunIssue = (path, message) => context.addIssue({ code: "custom", path, message });
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    issue([], "A step must be an object with an id and an action: agent and prompt, or script.");
    return z.NEVER;
  }
  if ("target" in value) {
    issue(["target"], STEP_TARGET_MESSAGE);
    return z.NEVER;
  }
  const agentless = parseAgentlessStep(value, issue);
  if (agentless !== undefined) return agentless;
  if ("script" in value) {
    if (refuseAgentOptions(value, issue)) return z.NEVER;
    return readRunResult(TriggerScriptStepSchema.safeParse(value), issue);
  }
  if (!("agent" in value) && !("prompt" in value)) {
    issue([], "A step needs an action: agent with prompt, or script.");
    return z.NEVER;
  }
  return readRunResult(TriggerAgentStepSchema.safeParse(withIdleDefault(value)), issue);
});

/** The kinds of step Hub runs itself, chosen by their key. */
function parseAgentlessStep(value: object, issue: RunIssue): TriggerStep | undefined {
  if ("wait" in value) return readRunResult(TriggerWaitStepSchema.safeParse(value), issue);
  if ("notify" in value) return readRunResult(TriggerNotifyStepSchema.safeParse(value), issue);
  if (!("request" in value)) return undefined;
  return readRunResult(TriggerRequestStepSchema.safeParse(value), issue);
}

function readRunResult<T>(parsed: z.ZodSafeParseResult<T>, issue: RunIssue): T {
  if (parsed.success) return parsed.data;
  for (const found of parsed.error.issues) issue(issuePath(found.path), found.message);
  return z.NEVER;
}

function issuePath(path: readonly PropertyKey[]): (string | number)[] {
  return path.map((segment) =>
    typeof segment === "symbol" ? (segment.description ?? String(segment)) : segment,
  );
}

/** A template is saved only once every `{{NAME}}` in it has a value. */
function refuseTemplatePlaceholders(document: object, context: z.RefinementCtx): void {
  for (const [key, value] of Object.entries(document)) {
    const found = unfilledTemplatePlaceholder(value);
    if (found !== undefined) {
      context.addIssue({ code: "custom", path: [key], message: `Replace ${found}` });
    }
  }
}

/** A request inserted from the service catalog is saved only once it has been filled in. */
function refuseServicePlaceholders(steps: readonly TriggerStep[], context: z.RefinementCtx): void {
  for (const [index, step] of steps.entries()) {
    if (!isRequestStep(step)) continue;
    for (const [field, value] of Object.entries(step.request)) {
      const found = leftoverPlaceholder(value);
      if (found === undefined) continue;
      context.addIssue({
        code: "custom",
        path: ["steps", index, "request", field],
        message: `Replace ${found}`,
      });
    }
  }
}

export const TriggerDocumentSchema = z
  .object({
    name: z.string().regex(IDENTIFIER),
    enabled: z.boolean().default(true),
    on: z.record(z.string().regex(EVENT_NAME), TriggerEventSchema),
    inputs: z.record(z.string().regex(IDENTIFIER), TriggerInputSchema).optional(),
    /** A distinct whole-trigger deadline; new one-run triggers normally omit it. */
    max_runtime: z.string().min(1).optional(),
    progress_message: z.boolean().optional(),
    reply_message: z.boolean().optional(),
    /** How many runs of this trigger may go at once. Absent means any number. */
    concurrency: ConcurrencySchema.optional(),
    /** When Hub stops starting runs of this trigger. Absent means never. */
    limits: LimitsSchema.optional(),
    /** One step, with its own target. Use `steps` for several. */
    run: TriggerRunSchema.optional(),
    /** The target every step shares. Only with `steps`. */
    target: TriggerTargetSchema.optional(),
    steps: z.array(TriggerStepSchema).optional(),
  })
  .strict()
  .superRefine((trigger, context) => {
    refuseServicePlaceholders(trigger.steps ?? [], context);
    refuseTemplatePlaceholders(trigger, context);
    if (
      trigger.progress_message === true &&
      Object.keys(trigger.on).some((event) => !hasProgressDestination(event))
    ) {
      context.addIssue({
        code: "custom",
        path: ["progress_message"],
        message: PROGRESS_DESTINATION_REQUIRED,
      });
    }
    if (trigger.reply_message === true) {
      for (const [event, definition] of Object.entries(trigger.on)) {
        const error = replyMessageError(event, definition.filters?.from_users);
        if (error !== undefined)
          context.addIssue({
            code: "custom",
            path: ["reply_message"],
            message: error,
          });
      }
    }
  })
  .superRefine((trigger, context) => {
    for (const [event, definition] of Object.entries(trigger.on)) {
      recurrenceIssues(event, definition, trigger.inputs, context);
      notificationIssues(definition, event, context);
      requiredLabelIssue(event, definition, context);
    }
    if (Object.keys(trigger.on).length === 0) {
      context.addIssue({
        code: "custom",
        path: ["on"],
        message: "at least one event is required",
      });
    }
    for (const { path, agent } of documentAgents(trigger)) {
      if ("choices" in agent && Object.keys(agent.choices).length === 0) {
        context.addIssue({
          code: "custom",
          path: [...path, "choices"],
          message: "at least one agent choice is required",
        });
      }
    }
  })
  .superRefine(actionIssues);

type AgentSelection = z.infer<typeof TriggerAgentSelectionSchema>;
interface ActionFields {
  run?: TriggerRun | undefined;
  steps?: TriggerStep[] | undefined;
  target?: TriggerTarget | undefined;
}

/** Every agent selection in the document, addressed by where it is written. */
export function documentAgents(
  document: ActionFields,
): { path: (string | number)[]; agent: AgentSelection }[] {
  if (document.run !== undefined) {
    return isScriptRun(document.run) ? [] : [{ path: ["run", "agent"], agent: document.run.agent }];
  }
  const found: { path: (string | number)[]; agent: AgentSelection }[] = [];
  for (const [index, step] of (document.steps ?? []).entries()) {
    if (isAgentStep(step)) found.push({ path: ["steps", index, "agent"], agent: step.agent });
  }
  return found;
}

/** `run` or `steps`, never both, and the fields that go with each. */
function actionIssues(trigger: ActionFields, context: z.RefinementCtx): void {
  const issue = (path: (string | number)[], message: string) =>
    context.addIssue({ code: "custom", path, message });
  if (trigger.run !== undefined && trigger.steps !== undefined) {
    issue(["steps"], "Use run for one step or steps for several, not both.");
  } else if (trigger.run === undefined && trigger.steps === undefined) {
    issue([], "A trigger needs run for one step or steps for several.");
  } else if (trigger.run !== undefined) {
    if (trigger.target !== undefined) {
      issue(["target"], "A top-level target goes with steps. With run, put target inside run.");
    }
  } else if (trigger.steps !== undefined) {
    stepsIssues(trigger.steps, trigger.target, issue);
  }
}

type IssueAdder = (path: (string | number)[], message: string) => void;

function stepsIssues(
  steps: readonly TriggerStep[],
  target: TriggerTarget | undefined,
  issue: IssueAdder,
): void {
  if (steps.length === 0) issue(["steps"], "steps needs at least one step.");
  if (steps.length > MAX_TRIGGER_STEPS) {
    issue(["steps"], `A trigger can have at most ${String(MAX_TRIGGER_STEPS)} steps.`);
  }
  if (target === undefined) {
    issue(["target"], "steps needs a top-level target with a daemon and a cwd.");
  } else if (target.worktree !== undefined && steps.some(isScriptStep)) {
    sharedWorktreeIssues(target.worktree, issue);
    worktreeContinuationIssues(steps, issue);
  }
  const seen = new Set<string>();
  for (const [index, step] of steps.entries()) {
    if (seen.has(step.id)) {
      issue(["steps", index, "id"], `The step id "${step.id}" is used more than once.`);
    }
    seen.add(step.id);
  }
  choicesIssues(steps, issue);
}

/** With a script step, the whole run shares one new worktree made from a branch its author names. */
function sharedWorktreeIssues(
  worktree: NonNullable<TriggerTarget["worktree"]>,
  issue: IssueAdder,
): void {
  if (worktree.mode !== "branch-off") {
    issue(
      ["target", "worktree", "mode"],
      "With a script step the worktree must be branch-off: one new worktree for the whole run.",
    );
  } else if (worktree.base === undefined) {
    issue(
      ["target", "worktree", "base"],
      "With a script step the worktree needs a base: the branch each run starts from.",
    );
  }
}

/** An agent carried into a later run would be working in a directory which was removed. */
function worktreeContinuationIssues(steps: readonly TriggerStep[], issue: IssueAdder): void {
  for (const [index, step] of steps.entries()) {
    if (!("continuation" in step) || step.continuation === undefined) continue;
    issue(
      ["steps", index, "continuation"],
      "continuation does not work here: each run's worktree is removed when the run ends.",
    );
  }
}

/**
 * Compiled triggers hold one table of named agents, so steps that choose between agents must list
 * the same choices. Otherwise a step could select an agent that only another step declared.
 */
function choicesIssues(steps: readonly TriggerStep[], issue: IssueAdder): void {
  let first: { choices: string } | undefined;
  for (const [index, step] of steps.entries()) {
    if (!isAgentStep(step) || !("choices" in step.agent)) continue;
    const choices = canonicalJson(step.agent.choices);
    if (first === undefined) first = { choices };
    else if (first.choices !== choices) {
      issue(
        ["steps", index, "agent", "choices"],
        "Steps that choose between agents must list the same choices as the first step that does.",
      );
    }
  }
}

export type TriggerDocument = z.infer<typeof TriggerDocumentSchema>;

function requiredLabelIssue(
  event: string,
  definition: z.infer<typeof TriggerEventSchema>,
  context: z.RefinementCtx,
): void {
  const addedLabel = isEditorEvent(event)
    ? eventDefinition(event).qualifiers.find(({ key }) => key === "label")
    : undefined;
  if (addedLabel?.required && !definition.filters?.label?.trim()) {
    context.addIssue({
      code: "custom",
      path: ["on", event, "filters", "label"],
      message: `${addedLabel.label} is required.`,
    });
  }
}

function recurrenceIssues(
  event: string,
  definition: z.infer<typeof TriggerEventSchema>,
  inputs: TriggerDocument["inputs"],
  context: z.RefinementCtx,
): void {
  if (event === "schedule.tick") {
    if (
      definition.recurrence === undefined ||
      definition.connection !== undefined ||
      definition.filters !== undefined
    ) {
      context.addIssue({
        code: "custom",
        path: ["on", event],
        message: "Schedule requires recurrence and does not accept connection or filters.",
      });
    }
    // A tick supplies no inputs; it runs with the declared defaults.
    for (const [name, input] of Object.entries(inputs ?? {})) {
      if (input.required !== true) continue;
      context.addIssue({
        code: "custom",
        path: ["inputs", name],
        message: "A trigger with a schedule cannot require an input; give it a default.",
      });
    }
  } else if (definition.recurrence !== undefined) {
    context.addIssue({
      code: "custom",
      path: ["on", event, "recurrence"],
      message: "Recurrence is only supported for schedule.tick.",
    });
  }
}

/** The poll has no connection and no actor; a filter it cannot evaluate must not pass silently. */
function notificationIssues(
  definition: z.infer<typeof TriggerEventSchema>,
  event: string,
  context: z.RefinementCtx,
): void {
  if (event !== "github.notification") {
    if (definition.filters?.reason !== undefined) {
      context.addIssue({
        code: "custom",
        path: ["on", event, "filters", "reason"],
        message: "reason is only supported for github.notification.",
      });
    }
    return;
  }
  if (definition.connection !== undefined) {
    context.addIssue({
      code: "custom",
      path: ["on", event, "connection"],
      message: "github.notification uses the Hub notification token and takes no connection.",
    });
  }
  for (const key of Object.keys(definition.filters ?? {})) {
    if (key === "from_users") {
      context.addIssue({
        code: "custom",
        path: ["on", event, "filters", key],
        message: NOTIFICATION_FROM_USERS_MESSAGE,
      });
    } else if (!(NOTIFICATION_FILTER_KEYS as readonly string[]).includes(key)) {
      context.addIssue({
        code: "custom",
        path: ["on", event, "filters", key],
        message: `github.notification supports only these filters: ${NOTIFICATION_FILTER_KEYS.join(", ")}.`,
      });
    }
  }
}
