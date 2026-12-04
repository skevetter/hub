import { describe, expect, it } from "vitest";
import { FULL_WORKER_CYCLE, WorkerCadence } from "./worker-cadence.js";

describe("WorkerCadence", () => {
  const cadence = () =>
    new WorkerCadence({ maintenanceIntervalMs: 5_000, terminalRecoveryIntervalMs: 1_000 });

  it("is fully due on the first tick", () => {
    expect(cadence().due(0)).toEqual(FULL_WORKER_CYCLE);
  });

  it("keeps each clock separate once a cycle started", () => {
    const worker = cadence();
    worker.started(FULL_WORKER_CYCLE, 10_000);
    expect(worker.due(10_250)).toEqual({ maintenance: false, terminalRecovery: false });
    expect(worker.due(11_000)).toEqual({ maintenance: false, terminalRecovery: true });
    worker.started({ maintenance: false, terminalRecovery: true }, 11_000);
    expect(worker.due(14_999)).toEqual({ maintenance: false, terminalRecovery: true });
    expect(worker.due(15_000)).toEqual({ maintenance: true, terminalRecovery: true });
  });

  it("is fully due again after a reset", () => {
    const worker = cadence();
    worker.started(FULL_WORKER_CYCLE, 10_000);
    worker.reset();
    expect(worker.due(10_001)).toEqual(FULL_WORKER_CYCLE);
  });

  it("stays due when the cycle that was due did not start", () => {
    const worker = cadence();
    worker.started(FULL_WORKER_CYCLE, 0);
    const skipped = worker.due(5_000);
    expect(skipped.maintenance).toBe(true);
    expect(worker.due(5_250).maintenance).toBe(true);
  });
});
