export type DurableWorkerHeartbeatSnapshot = {
  workerId?: string | null;
  status?: string | null;
  startedAt?: Date | string | number | null;
  heartbeatAt?: Date | string | number | null;
  lastSuccessfulCycleAt?: Date | string | number | null;
  activeOperationStartedAt?: Date | string | number | null;
};

export type DurableWorkerHealth = "healthy" | "stale" | "stopped" | "unknown";
export const DURABLE_WORKER_HEALTH_POLICY = Object.freeze({
  heartbeatMaxAgeMs: 45_000,
  idleCycleMaxAgeMs: 120_000,
  activeOperationMaxAgeMs: 5 * 60_000,
  startupGraceMs: 45_000,
  futureClockSkewMs: 5_000,
});

function timestamp(value: Date | string | number | null | undefined): number {
  if (value == null) return NaN;
  return value instanceof Date ? value.getTime() : new Date(value).getTime();
}

export function classifyDurableWorkerHealth(
  snapshot: DurableWorkerHeartbeatSnapshot | null | undefined,
  nowMs = Date.now(),
  policy = DURABLE_WORKER_HEALTH_POLICY,
): DurableWorkerHealth {
  if (!snapshot) return "unknown";
  if (snapshot.status === "STOPPED" || snapshot.status === "STOPPING") return "stopped";
  if (snapshot.status !== "RUNNING") return "unknown";

  const heartbeatAt = timestamp(snapshot.heartbeatAt);
  if (!Number.isFinite(heartbeatAt) || heartbeatAt > nowMs + policy.futureClockSkewMs) return "unknown";
  if (nowMs - heartbeatAt > policy.heartbeatMaxAgeMs) return "stale";

  const activeStartedAt = timestamp(snapshot.activeOperationStartedAt);
  if (Number.isFinite(activeStartedAt)) {
    if (activeStartedAt > nowMs + policy.futureClockSkewMs) return "unknown";
    // A worker with a fresh heartbeat and a known active operation is healthy
    // until the documented max-operation threshold is exceeded.
    return nowMs - activeStartedAt > policy.activeOperationMaxAgeMs ? "stale" : "healthy";
  }

  const lastCycleAt = timestamp(snapshot.lastSuccessfulCycleAt);
  if (Number.isFinite(lastCycleAt)) {
    if (lastCycleAt > nowMs + policy.futureClockSkewMs) return "unknown";
    return nowMs - lastCycleAt > policy.idleCycleMaxAgeMs ? "stale" : "healthy";
  }

  const startedAt = timestamp(snapshot.startedAt);
  if (Number.isFinite(startedAt) && startedAt <= nowMs + policy.futureClockSkewMs && nowMs - startedAt <= policy.startupGraceMs) return "healthy";
  // Legacy heartbeat rows created before progress fields existed remain compatible
  // while their heartbeat is fresh. Every new worker writes startedAt and cycle progress.
  if (!Number.isFinite(startedAt) && !Number.isFinite(lastCycleAt)) return "healthy";
  return "stale";
}

/** Fleet is healthy when at least one instance is live and progressing, unless a live instance is stuck. */
export function classifyDurableWorkerFleetHealth(
  snapshots: DurableWorkerHeartbeatSnapshot[],
  nowMs = Date.now(),
): { status: DurableWorkerHealth; healthyCount: number; liveCount: number; stalledCount: number; stoppedCount: number } {
  const rows = Array.isArray(snapshots) ? snapshots : [];
  const live = rows.filter((row) => row.status === "RUNNING" && Number.isFinite(timestamp(row.heartbeatAt)) && nowMs - timestamp(row.heartbeatAt) <= DURABLE_WORKER_HEALTH_POLICY.heartbeatMaxAgeMs && timestamp(row.heartbeatAt) <= nowMs + DURABLE_WORKER_HEALTH_POLICY.futureClockSkewMs);
  const classified = live.map((row) => classifyDurableWorkerHealth(row, nowMs));
  const healthyCount = classified.filter((status) => status === "healthy").length;
  const stalledCount = classified.filter((status) => status === "stale").length;
  const stoppedCount = rows.filter((row) => row.status === "STOPPED" || row.status === "STOPPING").length;
  const status: DurableWorkerHealth = stalledCount > 0 ? "stale" : healthyCount > 0 ? "healthy" : stoppedCount > 0 ? "stopped" : rows.length ? "stale" : "unknown";
  return { status, healthyCount, liveCount: live.length, stalledCount, stoppedCount };
}
