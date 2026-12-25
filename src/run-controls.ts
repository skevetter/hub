import type { Database } from "./db/types.js";
import { createEngineReruns, type RunReruns } from "./reruns/rerun.js";
import { createEngineTestRuns, type TestRuns } from "./test-runs/service.js";
import type { StopRun } from "./triggers/run-stop.js";
import type { DurableWorkflowEngine } from "./workflows/engine.js";
import type { DecideWaitStep } from "./workflows/wait-step.js";

/** What acts on an existing run, shared by the API and the dashboard. */
export interface RunControls {
  stopRun: StopRun;
  decideWaitStep: DecideWaitStep;
  /** Null without a database. */
  runReruns: RunReruns | null;
  testRuns: TestRuns | null;
}

export function createRunControls(
  database: Database | null,
  engine: DurableWorkflowEngine,
): RunControls {
  return {
    stopRun: engine.stopRun.bind(engine),
    decideWaitStep: engine.decideWaitStep.bind(engine),
    runReruns: createEngineReruns(database, engine),
    testRuns: createEngineTestRuns(database, engine),
  };
}

/** Just the controls, for a holder of more than them. */
export function runControlsOf({
  stopRun,
  decideWaitStep,
  runReruns,
  testRuns,
}: RunControls): RunControls {
  return { stopRun, decideWaitStep, runReruns, testRuns };
}
