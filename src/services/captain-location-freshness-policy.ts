/**
 * Dispatch freshness is based on when the Backend received the location, not
 * the client fix timestamp. Device fix age is separately validated at ingress.
 */
export function captainLocationFreshnessCutoff(nowMs: number, maxAgeMs: number): number {
  return nowMs - Math.max(0, maxAgeMs);
}

export function isCaptainServerLocationFresh(
  serverReceivedAtMs: number,
  nowMs: number,
  maxAgeMs: number,
): boolean {
  return Number.isFinite(serverReceivedAtMs)
    && serverReceivedAtMs > 0
    && serverReceivedAtMs <= nowMs + 15_000
    && serverReceivedAtMs >= captainLocationFreshnessCutoff(nowMs, maxAgeMs);
}

export function captainMongoFreshLocationFilter(nowMs: number, maxAgeMs: number) {
  return {
    locationUpdatedAt: {
      $gte: new Date(captainLocationFreshnessCutoff(nowMs, maxAgeMs)),
      // Match Redis' small future-clock-skew allowance exactly. These are
      // server-generated timestamps; a larger future value is invalid.
      $lte: new Date(nowMs + 15_000),
    },
  };
}
