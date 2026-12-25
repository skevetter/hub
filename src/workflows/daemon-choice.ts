export interface ListedDaemon {
  name: string;
  daemonId: string;
}

export interface DaemonChoiceTarget {
  daemon: string;
  daemonId: string;
  /** Present only when the trigger lists several, in order of preference. */
  daemons?: readonly ListedDaemon[] | undefined;
}

export interface DaemonChoiceFacts {
  /** Daemons Hub can dispatch to now. Undefined when the caller does not track that. */
  dispatchable: readonly string[] | undefined;
  /** The daemon holding the conversation this step continues. */
  sessionDaemonId?: string | undefined;
  /** The listed daemon an earlier step of this run ran on. */
  previousDaemonId?: string | undefined;
}

/**
 * The daemon a step runs on, chosen before anything about the step is stored. A conversation stays
 * on the machine that holds it, even when that machine is offline. Otherwise a run stays where it
 * already is while it can, then takes the first available daemon in list order. With none
 * available it is the first listed, and the step waits; every retry chooses again.
 */
export function chooseDaemon(
  target: DaemonChoiceTarget,
  { dispatchable, sessionDaemonId, previousDaemonId }: DaemonChoiceFacts,
): { daemonId: string; name: string | undefined } {
  const { daemons } = target;
  const first = { daemonId: target.daemonId, name: target.daemon };
  if (daemons === undefined) return first;
  const listed = (id: string) => daemons.find(({ daemonId }) => daemonId === id);
  if (sessionDaemonId !== undefined) {
    return { daemonId: sessionDaemonId, name: listed(sessionDaemonId)?.name };
  }
  const available = (id: string) => dispatchable === undefined || dispatchable.includes(id);
  const previous = previousDaemonId === undefined ? undefined : listed(previousDaemonId);
  if (previous !== undefined && available(previous.daemonId)) return previous;
  return daemons.find(({ daemonId }) => available(daemonId)) ?? first;
}
