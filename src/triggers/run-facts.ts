import { loadYaml } from "../config/yaml.js";
import { z } from "zod";
import { parseTriggerDocument } from "./configuration/document.js";
import { triggerStepsView } from "./step-view.js";

/** What the Run now action needs to know about a trigger's active revision. */
export interface TriggerRunFacts {
  manual: boolean;
  /** The manual event is the trigger's only event, so an empty audience leaves nothing that can start it. */
  manualOnly: boolean;
  noCallers: boolean;
  runsScript: boolean;
}

const NO_FACTS: TriggerRunFacts = {
  manual: false,
  manualOnly: false,
  noCallers: false,
  runsScript: false,
};

/** Migrated multi-step triggers store their compiled trigger inside a wrapper document. */
const LegacyWrapperSchema = z.object({
  legacy_multistep: z.object({
    trigger: z.object({
      on: z.string(),
      filters: z.object({ from_users: z.array(z.string()).optional() }).optional(),
      steps: z.array(z.object({ kind: z.string().optional() })),
    }),
  }),
});

export function triggerRunFacts(format: "single_run" | "legacy_multistep", yaml: string) {
  return format === "legacy_multistep" ? legacyRunFacts(yaml) : singleRunFacts(yaml);
}

function legacyRunFacts(yaml: string): TriggerRunFacts {
  try {
    const parsed = LegacyWrapperSchema.safeParse(loadYaml(yaml));
    if (!parsed.success) return NO_FACTS;
    const { on, filters, steps } = parsed.data.legacy_multistep.trigger;
    return {
      manual: on === "manual.run",
      manualOnly: on === "manual.run",
      // A preserved workflow without an allowlist denies every caller.
      noCallers: on === "manual.run" && (filters?.from_users?.length ?? 0) === 0,
      runsScript: steps.some((step) => step.kind === "script"),
    };
  } catch {
    return NO_FACTS;
  }
}

function singleRunFacts(yaml: string): TriggerRunFacts {
  const steps = triggerStepsView(yaml, { detail: false });
  const runsScript = steps.status === "ready" && steps.steps.some(({ kind }) => kind === "script");
  try {
    const { on } = parseTriggerDocument(yaml);
    const event = on["manual.run"];
    return {
      manual: event !== undefined,
      manualOnly: event !== undefined && Object.keys(on).length === 1,
      noCallers: event?.filters?.from_users?.length === 0,
      runsScript,
    };
  } catch {
    return { ...NO_FACTS, runsScript };
  }
}
