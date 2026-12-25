import type { TriggerTarget } from "./schema.js";
import { targetDaemons } from "./steps.js";

/** The daemons as the form holds them: the first choice, and the ones tried after it. */
interface FormDaemons {
  daemon: string;
  fallbackDaemons?: string[];
}

export function formDaemons(target: Pick<TriggerTarget, "daemon">): FormDaemons {
  const [daemon = "", ...rest] = targetDaemons(target);
  return { daemon, ...(rest.length === 0 ? {} : { fallbackDaemons: rest }) };
}

/** A string for one daemon, as it is always written, and a list only for several. */
export function targetDaemonValue({
  daemon,
  fallbackDaemons = [],
}: FormDaemons): string | string[] {
  return fallbackDaemons.length === 0 ? daemon : [daemon, ...fallbackDaemons];
}

export function fallbackDaemonErrors({ daemon, fallbackDaemons = [] }: FormDaemons): {
  fallbackDaemons?: string;
} {
  if (fallbackDaemons.includes("")) {
    return { fallbackDaemons: "Select a daemon, or remove the row." };
  }
  return new Set([daemon, ...fallbackDaemons]).size > fallbackDaemons.length
    ? {}
    : { fallbackDaemons: "A daemon can be listed only once." };
}
