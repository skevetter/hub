export const USAGE_RANGES = ["7d", "30d", "90d"] as const;
export type UsageRange = (typeof USAGE_RANGES)[number];
export const DEFAULT_USAGE_RANGE: UsageRange = "7d";
export const USAGE_RANGE_DAYS: Record<UsageRange, number> = { "7d": 7, "30d": 30, "90d": 90 };

/**
 * The default range shares its key with the reads that only want the limits, so a page holding
 * both asks once.
 */
export function usageQueryKey(accountId: string, organizationId: string, range: UsageRange) {
  const key = ["usage", accountId, organizationId];
  return range === DEFAULT_USAGE_RANGE ? key : [...key, range];
}
