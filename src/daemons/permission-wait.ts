import { z } from "zod";
import type { AgentEvent } from "./agents/index.js";

/**
 * How long a permission request may stay open before the run fails. Nobody is at the keyboard for
 * a Hub run, but someone watching it in the Paseo app can still answer within this time.
 */
export const PERMISSION_WAIT_MS = 2 * 60_000;

export const PERMISSION_REQUIRED_PREFIX = "permission required";

/** Names only: a tool name, and a command prefix rule. Never the command or its arguments. */
const TOOL_NAME = /^[A-Za-z0-9_.:-]{1,64}$/u;
const PREFIX_RULE = /^[A-Za-z0-9_.-]{1,24}( [A-Za-z0-9_.-]{1,24}){0,2}:\*$/u;

const RequestSchema = z.object({
  id: z.string().optional(),
  name: z.string().optional(),
  suggestions: z.array(z.unknown()).optional(),
});
const SuggestionSchema = z.object({
  type: z.literal("addRules"),
  rules: z.array(z.object({ toolName: z.string(), ruleContent: z.string() })),
});
const PendingSchema = z.object({ pendingPermissions: z.array(z.unknown()) });

interface Wait {
  /** Open request ids, each with what it asked for. The oldest names the failure. */
  requests: Map<string, string>;
  cancel: () => void;
}

/** The prefix rule the provider itself suggests, such as `git config:*`, when it is safe to show. */
function suggestedRule(tool: string, suggestions: readonly unknown[]): string | undefined {
  return suggestions
    .flatMap((suggestion) => SuggestionSchema.safeParse(suggestion).data?.rules ?? [])
    .find((rule) => rule.toolName === tool && PREFIX_RULE.test(rule.ruleContent))?.ruleContent;
}

function describeRequest(candidate: unknown): { id: string; asked: string } {
  const request = RequestSchema.safeParse(candidate).data ?? {};
  const tool = request.name !== undefined && TOOL_NAME.test(request.name) ? request.name : "a tool";
  const rule = suggestedRule(tool, request.suggestions ?? []);
  return {
    id: request.id ?? "",
    asked: rule === undefined ? tool : `${tool}(${rule})`,
  };
}

/** Fails a run whose agent waits on a permission request that nobody answers. */
export class PermissionWaits {
  private readonly waits = new Map<string, Wait>();

  constructor(
    private readonly schedule: (callback: () => Promise<void>, delayMs: number) => () => void,
    private readonly expire: (executionId: string, reason: string) => Promise<void>,
  ) {}

  observe(executionId: string, event: AgentEvent): void {
    if (event.type === "agent_stream") {
      if (event.event.type === "permission_requested") {
        this.add(executionId, describeRequest(event.event.request));
      } else if (event.event.type === "permission_resolved") {
        this.resolve(executionId, event.event.requestId);
      }
      return;
    }
    // A snapshot, read when Hub starts watching, is the whole truth: a restart loses the events.
    if (event.type !== "agent_snapshot") return;
    const pending = PendingSchema.safeParse(event.agent).data?.pendingPermissions;
    if (pending === undefined) return;
    if (pending.length === 0) this.clear(executionId);
    else for (const request of pending) this.add(executionId, describeRequest(request));
  }

  clear(executionId: string): void {
    this.waits.get(executionId)?.cancel();
    this.waits.delete(executionId);
  }

  clearAll(): void {
    for (const { cancel } of this.waits.values()) cancel();
    this.waits.clear();
  }

  private add(executionId: string, request: { id: string; asked: string }): void {
    const open = this.waits.get(executionId);
    if (open !== undefined) {
      open.requests.set(request.id, request.asked);
      return;
    }
    const requests = new Map([[request.id, request.asked]]);
    const cancel = this.schedule(async () => {
      this.waits.delete(executionId);
      const [asked] = requests.values();
      await this.expire(executionId, `${PERMISSION_REQUIRED_PREFIX}: ${asked ?? "a tool"}`);
    }, PERMISSION_WAIT_MS);
    this.waits.set(executionId, { requests, cancel });
  }

  private resolve(executionId: string, requestId: string): void {
    const open = this.waits.get(executionId);
    if (open === undefined) return;
    open.requests.delete(requestId);
    if (open.requests.size === 0) this.clear(executionId);
  }
}
