/**
 * A re-run is a new receipt holding a copy of the original event. Its delivery id is the whole
 * link between the two runs, and it also makes a repeated request one run: the organization's
 * delivery ids are unique. No provider delivery and no caller-supplied key can take this shape,
 * because manual and webhook delivery ids are hashed.
 */
const RERUN_DELIVERY = /^rerun:([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}):/u;

export function rerunDeliveryPrefix(originalRunId: string): string {
  return `rerun:${originalRunId}:`;
}

export function rerunDeliveryId(originalRunId: string, requestDigest: string): string {
  return `${rerunDeliveryPrefix(originalRunId)}${requestDigest}`;
}

/** The run this delivery repeats, or undefined for an event that arrived from outside. */
export function rerunOf(deliveryId: string): string | undefined {
  return RERUN_DELIVERY.exec(deliveryId)?.[1];
}
