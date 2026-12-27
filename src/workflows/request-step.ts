import { REQUEST_UNREACHABLE_PREFIX } from "./retry-reasons.js";
import { z } from "zod";
import type { CompiledNotifyStep, CompiledRequestStep, JsonValue } from "../config/compiler.js";
import { gitHubInstallationScope } from "../config/github-authority.js";
import { validateRequestGitHubConnection } from "../config/request-step.js";
import type { NotifyRun } from "../alerts/notify.js";
import { alertErrorMessage } from "../alerts/notifier.js";
import { retryWithBackoff, type BackoffPolicy, type RetryRuntime } from "../db/retry.js";
import type {
  AcceptedTriggerRunRecord,
  Database,
  WorkflowStepRunRecord,
  WorkflowWakeupRecord,
} from "../db/types.js";
import type { RunTimeline } from "../run-timeline/index.js";
import { renderExpressionTemplate, type ExpressionContext } from "./expression.js";
import type { OutboundResponse, SendRequest } from "./http-request.js";
import {
  resolveRequestHeaders,
  type RequestCredentials,
  type ResolvedHeaders,
} from "./request-credentials.js";
import { NOTIFY_FAILED_PREFIX, NOTIFY_INTERRUPTED_REASON } from "./notify-step-reasons.js";
import { renderRequest } from "./request-render.js";
import { REQUEST_INTERRUPTED_REASON } from "./request-step-reasons.js";

/** Time past a request's own limit before deadline recovery acts on it. */
const DEADLINE_GRACE_MS = 30_000;
const MAX_ACTIVE_REQUESTS = 20;
const CAP_RETRY_MS = 2_000;
const ACTIVE_RETRY_MS = 1_000;
const FINISH_BACKOFF: BackoffPolicy = { baseMs: 500, factor: 2, capMs: 15_000, maxAttempts: 8 };

/** What a finished request step stores as its output and later steps can read. */
interface RequestStepResult {
  status: number;
  body: JsonValue;
  truncated: boolean;
}

export interface RequestStepRuntimeOptions {
  database: Database;
  send: SendRequest;
  credentials: RequestCredentials | undefined;
  /** Without it a notify step fails. */
  notify: NotifyRun | undefined;
  now: () => Date;
  report: (error: unknown, operation: string, diagnostic?: Record<string, unknown>) => void;
  failRun: (triggerRunId: string, reason: string, stepId: string) => Promise<void>;
  notifyStarted: (triggerRunId: string) => Promise<void>;
  retry?: RetryRuntime | undefined;
  timeline?: RunTimeline | undefined;
}

export interface RequestStepLaunch {
  run: AcceptedTriggerRunRecord;
  step: CompiledRequestStep | CompiledNotifyStep;
  stepRun: WorkflowStepRunRecord;
  context: ExpressionContext;
  /** Another step of this run has already started, so the source has been told. */
  runAlreadyStarted: boolean;
}

interface Outcome {
  status: "succeeded" | "failed" | "timed_out";
  reason?: string;
  output: RequestStepResult | null;
}

/** A send whose run data has been filled in. */
type Delivery = (timeoutMs: number, stopped: AbortSignal) => Promise<Outcome>;

/**
 * Sends request and notify steps for the durable workflow engine, each in a task of its own so a slow service
 * does not hold up other runs. A request is sent at most once: the step is marked running first,
 * and a Hub that restarts fails it as interrupted. Headers and bodies are never stored or logged.
 */
export class RequestStepRuntime {
  private readonly active = new Map<string, { controller: AbortController; done: Promise<void> }>();

  constructor(private readonly options: RequestStepRuntimeOptions) {}

  isActive(triggerRunId: string): boolean {
    return this.active.has(triggerRunId);
  }

  activeRunIds(): string[] {
    return [...this.active.keys()];
  }

  async releaseForActiveRequest(wakeup: WorkflowWakeupRecord): Promise<void> {
    await this.releaseLater(wakeup, ACTIVE_RETRY_MS);
  }

  async stop(): Promise<void> {
    for (const { controller } of this.active.values()) controller.abort();
    await Promise.all([...this.active.values()].map(({ done }) => done));
  }

  async stopRun(triggerRunId: string): Promise<void> {
    const active = this.active.get(triggerRunId);
    if (active === undefined) return;
    active.controller.abort();
    await active.done;
  }

  async start(
    launch: RequestStepLaunch,
    wakeup: WorkflowWakeupRecord,
  ): Promise<"deferred" | undefined> {
    const { run, step, stepRun } = launch;
    const { database } = this.options;
    if (this.active.size >= MAX_ACTIVE_REQUESTS) {
      await this.releaseLater(wakeup, CAP_RETRY_MS);
      return "deferred";
    }
    let delivery: Delivery;
    try {
      delivery = this.prepare(launch);
    } catch (error) {
      await this.options.failRun(run.id, message(error), step.id);
      return undefined;
    }
    const startedAt = this.options.now();
    const timeoutMs = Math.max(
      0,
      Math.min(step.maxRuntimeMs, run.deadlineAt.getTime() - startedAt.getTime()),
    );
    const started = await database.startWorkflowScriptStep({
      stepRunId: stepRun.id,
      startedAt,
      deadlineAt: new Date(
        Math.min(run.deadlineAt.getTime(), startedAt.getTime() + timeoutMs + DEADLINE_GRACE_MS),
      ),
      output: null,
    });
    if (started?.started !== true) {
      await database.deleteWorkflowWakeup(run.id, wakeup.leaseExpiresAt);
      return undefined;
    }
    try {
      this.options.timeline?.recordStepStart(
        { organizationId: run.organizationId, triggerRunId: run.id },
        started.stepRun.stepId,
      );
    } catch (error) {
      this.options.report(error, "run.timeline.capture", { triggerRunId: run.id });
    }
    if (!launch.runAlreadyStarted) await this.options.notifyStarted(run.id);
    this.track(launch, delivery, timeoutMs);
    await database.deleteWorkflowWakeup(run.id, wakeup.leaseExpiresAt);
    return undefined;
  }

  /** A step left running by a Hub that is gone. It may have been delivered, so it only fails. */
  async recoverOrphan(
    step: CompiledRequestStep | CompiledNotifyStep,
    stepRun: WorkflowStepRunRecord,
    wakeup: WorkflowWakeupRecord,
  ): Promise<"deferred" | undefined> {
    if (this.isActive(stepRun.triggerRunId)) {
      await this.releaseForActiveRequest(wakeup);
      return "deferred";
    }
    await this.finish(stepRun.id, {
      status: "failed",
      reason: step.kind === "notify" ? NOTIFY_INTERRUPTED_REASON : REQUEST_INTERRUPTED_REASON,
      output: null,
    });
    return undefined;
  }

  private async releaseLater(wakeup: WorkflowWakeupRecord, delayMs: number): Promise<void> {
    if (wakeup.leaseExpiresAt === null) return;
    const now = this.options.now();
    await this.options.database.releaseWorkflowWakeup(
      wakeup.triggerRunId,
      now,
      wakeup.leaseExpiresAt,
      new Date(now.getTime() + delayMs),
    );
  }

  private prepare({ run, step, context }: RequestStepLaunch): Delivery {
    if (step.kind === "notify") {
      const text = renderExpressionTemplate(step.notify.message, context);
      if (text.trim() === "") throw new Error(`${NOTIFY_FAILED_PREFIX}: the message is empty`);
      return (_timeoutMs, stopped) => this.notify(run, text, stopped);
    }
    const rendered = renderRequest(step.request, context);
    return (timeoutMs, stopped) => this.send({ run, step }, rendered, timeoutMs, stopped);
  }

  /** The sender has its own time limit. A stop does not wait for it. */
  private async notify(
    run: AcceptedTriggerRunRecord,
    text: string,
    stopped: AbortSignal,
  ): Promise<Outcome> {
    try {
      const { notify } = this.options;
      if (notify === undefined) throw new Error("this Hub cannot send notifications");
      const sent = notify({
        organizationId: run.organizationId,
        projectId: run.projectId,
        runId: run.id,
        triggerName: run.configuredTriggerName,
        text,
      });
      await Promise.race([sent, aborted(stopped)]);
      return { status: "succeeded", output: null };
    } catch (error) {
      // The error may carry the webhook address, which only its short form leaves out.
      const reason = `${NOTIFY_FAILED_PREFIX}: ${alertErrorMessage(error)}`;
      return { status: "failed", reason, output: null };
    }
  }

  private track(launch: RequestStepLaunch, delivery: Delivery, timeoutMs: number): void {
    const { run, step, stepRun } = launch;
    const controller = new AbortController();
    const done = delivery(timeoutMs, controller.signal)
      // Stopped by a cancel or a shutdown: whoever stopped it owns the step's status.
      .then((outcome) => (controller.signal.aborted ? undefined : this.finish(stepRun.id, outcome)))
      .catch((error: unknown) =>
        this.options.report(error, "workflow.request.finish", {
          triggerRunId: run.id,
          stepId: step.id,
        }),
      )
      .finally(() => this.active.delete(run.id));
    this.active.set(run.id, { controller, done });
  }

  private async send(
    launch: { run: AcceptedTriggerRunRecord; step: CompiledRequestStep },
    rendered: ReturnType<typeof renderRequest>,
    timeoutMs: number,
    stopped: AbortSignal,
  ): Promise<Outcome> {
    const { run, step } = launch;
    const deadline = AbortSignal.timeout(timeoutMs);
    const headers = step.request.headers ?? {};
    let sending = false;
    try {
      const target = { method: step.request.method, url: rendered.url, body: rendered.body };
      const github = step.github;
      if (github !== undefined) {
        validateRequestGitHubConnection(target.url, Object.entries(headers), github.connection);
      }
      const resolved = await resolveRequestHeaders({
        credentials: this.options.credentials,
        projectId: run.projectId,
        target:
          github === undefined
            ? target
            : { ...target, github: gitHubInstallationScope(github, run.triggerContext) },
        headers,
      });
      try {
        const signal = AbortSignal.any([stopped, deadline]);
        if (github !== undefined) signal.throwIfAborted();
        sending = true;
        const response = await this.options.send({
          method: target.method,
          url: target.url,
          ...outboundContent(rendered, resolved),
          signal,
        });
        return responseOutcome(response, resolved.secrets);
      } finally {
        await resolved
          .release()
          .catch((error: unknown) =>
            this.options.report(error, "workflow.request.revoke", { triggerRunId: run.id }),
          );
      }
    } catch (error) {
      if (deadline.aborted && (sending || step.github === undefined)) {
        const seconds = String(Math.ceil(timeoutMs / 1_000));
        return {
          status: "timed_out",
          reason: `request timed out after ${seconds}s. It may have reached the service.`,
          output: null,
        };
      }
      const prefix = isUnreachable(error) ? REQUEST_UNREACHABLE_PREFIX : "request failed";
      return { status: "failed", reason: `${prefix}: ${message(error)}`, output: null };
    }
  }

  private async finish(stepRunId: string, outcome: Outcome): Promise<void> {
    await retryWithBackoff(
      () =>
        this.options.database.updateWorkflowScriptStep(stepRunId, {
          status: outcome.status,
          output: outcome.output,
          ...(outcome.reason === undefined ? {} : { failureReason: outcome.reason }),
          at: this.options.now(),
        }),
      { policy: FINISH_BACKOFF, ...this.options.retry },
    );
  }
}

function aborted(signal: AbortSignal): Promise<never> {
  return new Promise((_resolve, reject) => {
    const stop = () => reject(new Error("stopped"));
    if (signal.aborted) stop();
    else signal.addEventListener("abort", stop, { once: true });
  });
}

/** A body a connection's provider checked goes out as the JSON it was checked as. */
function outboundContent(rendered: ReturnType<typeof renderRequest>, resolved: ResolvedHeaders) {
  const { jsonBody } = resolved;
  const entries = Object.entries(resolved.headers);
  const contentType =
    jsonBody === undefined ? rendered.contentType : "application/json; charset=utf-8";
  const declared =
    jsonBody === undefined && entries.some(([name]) => name.toLowerCase() === "content-type");
  const headers =
    contentType === undefined || declared
      ? resolved.headers
      : {
          ...Object.fromEntries(entries.filter(([name]) => name.toLowerCase() !== "content-type")),
          "content-type": contentType,
        };
  return { headers, body: jsonBody ?? rendered.body };
}

function responseOutcome(response: OutboundResponse, secrets: readonly string[]): Outcome {
  let text = response.body;
  for (const secret of secrets) {
    if (secret === "") continue;
    // A JSON response echoes a quote or backslash escaped, so both spellings are removed.
    for (const spelling of [secret, JSON.stringify(secret).slice(1, -1)]) {
      text = text.replaceAll(spelling, "***");
    }
  }
  const output: RequestStepResult = {
    status: response.status,
    body: responseBody(text, response),
    truncated: response.truncated,
  };
  if (response.status >= 200 && response.status < 300) return { status: "succeeded", output };
  return { status: "failed", reason: `request returned HTTP ${String(response.status)}`, output };
}

function responseBody(text: string, response: OutboundResponse): JsonValue {
  if (!response.truncated && /[/+]json\b/iu.test(response.contentType)) {
    try {
      return z.json().parse(JSON.parse(text));
    } catch {
      // Not the JSON it claimed to be; keep the text.
    }
  }
  return text;
}

/** A socket or DNS error, such as ECONNRESET: the service was not reached, or its answer was lost. */
function isUnreachable(error: unknown): boolean {
  if (!(error instanceof Error) || !("code" in error)) return false;
  return typeof error.code === "string" && /^E(?!RR_)[A-Z_]+$/u.test(error.code);
}

function message(error: unknown): string {
  return error instanceof Error ? error.message : "unknown error";
}
