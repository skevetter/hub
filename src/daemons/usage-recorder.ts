import type { Database } from "../db/types.js";
import { hasCountableUsage, meterUsage, type UsageReading } from "./usage-meter.js";

type UsageStore = Pick<Database, "findAgentExecutionById" | "recordAgentExecutionUsage">;

/** Writes what an execution's agent reports, one reading at a time per execution. */
export class UsageRecorder {
  private readonly pending = new Map<string, Promise<void>>();

  constructor(
    private readonly database: UsageStore,
    private readonly report: (error: unknown, executionId: string) => void,
  ) {}

  observe(executionId: string, reading: UsageReading): void {
    // Claude Code sends an update for every streamed delta, nearly all without figures.
    if (reading.kind === "usage_updated" && !hasCountableUsage(reading.usage)) return;
    const next = (this.pending.get(executionId) ?? Promise.resolve())
      .then(() => this.record(executionId, reading))
      .catch((error: unknown) => this.report(error, executionId));
    this.pending.set(executionId, next);
    void next.then(() => {
      if (this.pending.get(executionId) === next) this.pending.delete(executionId);
      return undefined;
    });
  }

  /** Resolves once every reading already received for the execution has been written. */
  async settled(executionId: string): Promise<void> {
    await this.pending.get(executionId);
  }

  private async record(executionId: string, reading: UsageReading): Promise<void> {
    const execution = await this.database.findAgentExecutionById(executionId);
    if (execution === undefined) return;
    const previous = execution.usage ?? null;
    const finished = execution.status !== "spawning" && execution.status !== "running";
    const usage = meterUsage(previous, reading, finished);
    if (usage === null || usage === previous) return;
    await this.database.recordAgentExecutionUsage(executionId, usage);
  }
}
