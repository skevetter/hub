import { logger } from "../logger.js";

const SAMPLE_MS = 500;
/** Database reads time out after 3 seconds, so a shorter wait is worth knowing about. */
const STALL_MS = 1_000;

export interface EventLoopStall {
  /** How long past its time a timer ran. */
  stalledMs: number;
  /** Processor time the Hub used meanwhile: near the stall means its own code held the loop. */
  cpuMs: number;
  heapUsedMb: number;
}

/**
 * Says when the process stopped running timers, which otherwise shows only as unrelated database
 * timeouts. The log lines before it say what started the work.
 */
export function watchEventLoopStalls(
  report: (stall: EventLoopStall) => void = (stall) =>
    logger.warn({ operation: "process.event_loop_stall", ...stall }, "event loop stalled"),
): () => void {
  let dueAt = performance.now() + SAMPLE_MS;
  let cpu = process.cpuUsage();
  const timer = setInterval(() => {
    const now = performance.now();
    const used = process.cpuUsage(cpu);
    const stalledMs = Math.round(now - dueAt);
    if (stalledMs >= STALL_MS) {
      report({
        stalledMs,
        cpuMs: Math.round((used.user + used.system) / 1_000),
        heapUsedMb: Math.round(process.memoryUsage().heapUsed / 1_048_576),
      });
    }
    dueAt = now + SAMPLE_MS;
    cpu = process.cpuUsage();
  }, SAMPLE_MS);
  timer.unref();
  return () => clearInterval(timer);
}
