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

/**
 * A test run is admitted on a copy of a stored event, under an id that says whether Hub's replies
 * to that event's source are held back.
 */
const TEST_DELIVERY =
  /^(test|test-live):([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}):/u;

export function testDeliveryPrefix(receiptId: string, holdReplies: boolean): string {
  return `${holdReplies ? "test" : "test-live"}:${receiptId}:`;
}

/** The test this delivery is, or undefined for every other delivery. */
export function testOf(deliveryId: string): { receiptId: string; held: boolean } | undefined {
  const match = TEST_DELIVERY.exec(deliveryId);
  const [, kind, receiptId] = match ?? [];
  return receiptId === undefined ? undefined : { receiptId, held: kind === "test" };
}

/** Whether the delivery is a copy Hub made of an earlier one, for one run of one trigger. */
export function isCopiedDelivery(deliveryId: string): boolean {
  return rerunOf(deliveryId) !== undefined || testOf(deliveryId) !== undefined;
}

/** SQL for "this receipt's delivery was not a test run". */
export function notATestDelivery(column: string): string {
  return `${column} !~ '^test(-live)?:'`;
}

/**
 * Whether a manual run was asked for with an API key or a CLI login. The dashboard's Run now marks
 * its own deliveries apart.
 */
export function startedThroughApi(source: string, deliveryId: string): boolean {
  return source === "manual.run" && deliveryId.startsWith("public-manual-");
}
