import { SquareTerminal } from "lucide-react";
import type { ReactNode } from "react";

type TriggerAction =
  | { kind: "legacy" }
  | { kind: "script" }
  | { kind: "agent"; agent: string }
  | { kind: "advanced" };

/**
 * The line under a trigger's name in the list: what it runs. A script has no provider to name,
 * so it says so with the terminal glyph.
 */
export function triggerSecondaryLine({ action }: { action: TriggerAction }): ReactNode {
  if (action.kind === "legacy") return "Legacy YAML";
  if (action.kind === "script") {
    return (
      <span className="inline-flex items-center gap-1">
        <SquareTerminal aria-hidden="true" className="size-3.5 shrink-0" />
        Script
      </span>
    );
  }
  return action.kind === "agent" ? action.agent : "Advanced YAML";
}
