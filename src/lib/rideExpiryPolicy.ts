export type RideSearchExpiryPolicy = {
  maxAttempts: number;
  offerTtlSeconds: number;
  normalRetrySeconds: number;
  escalatedRetrySeconds: number;
};

/**
 * Search timeout is derived from the existing dispatch policy: the dispatcher
 * may run maxAttempts + 1 times (the current terminal check is `attempt > max`),
 * and every inter-attempt wait is bounded by the longest configured offer/retry
 * interval. This deliberately adds no independent business timeout.
 */
export function calculateRideSearchExpiryAt(createdAt: Date, policy: RideSearchExpiryPolicy): Date {
  const values = [policy.maxAttempts, policy.offerTtlSeconds, policy.normalRetrySeconds, policy.escalatedRetrySeconds];
  if (!Number.isFinite(createdAt.getTime()) || values.some((value) => !Number.isFinite(value) || value <= 0)) {
    throw new Error("Ride search expiry policy and creation timestamp must be valid positive values");
  }
  const attemptsIncludingTerminalCheck = Math.floor(policy.maxAttempts) + 1;
  const longestExistingDelaySeconds = Math.max(policy.offerTtlSeconds, policy.normalRetrySeconds, policy.escalatedRetrySeconds);
  return new Date(createdAt.getTime() + attemptsIncludingTerminalCheck * longestExistingDelaySeconds * 1000);
}
