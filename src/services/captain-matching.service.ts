export type CaptainDispatchTravelMode = "DRIVE" | "TWO_WHEELER";

export function dispatchTravelModeForJobType(jobType: "FOOD_DELIVERY" | "BIKE_RIDE"): CaptainDispatchTravelMode {
  return jobType === "BIKE_RIDE" ? "TWO_WHEELER" : "DRIVE";
}

export type CaptainFairnessSignals = {
  acceptedOffers: number;
  explicitDeclines: number;
  avoidableCaptainCancellations: number;
  lastIdleStartedAt: Date | string | null;
};

export type CaptainMatchEdge = {
  jobIndex: number;
  captainIndex: number;
  roadEtaSeconds: number;
  eligible: boolean;
};

export type CaptainDispatchScoringConfig = {
  etaWeight: number;
  idleFairnessWeight: number;
  idleFairnessCapSeconds: number;
  acceptancePenaltyCapSeconds: number;
  cancellationPenaltyCapSeconds: number;
  minimumAcceptanceSamples: number;
};

export const DEFAULT_CAPTAIN_DISPATCH_SCORING: Readonly<CaptainDispatchScoringConfig> = Object.freeze({
  etaWeight: 1,
  idleFairnessWeight: 0.25,
  idleFairnessCapSeconds: 15,
  acceptancePenaltyCapSeconds: 2,
  cancellationPenaltyCapSeconds: 10,
  minimumAcceptanceSamples: 10,
});

function normalizeScoringConfig(config: Partial<CaptainDispatchScoringConfig> = {}): CaptainDispatchScoringConfig {
  const value = { ...DEFAULT_CAPTAIN_DISPATCH_SCORING, ...config };
  return {
    etaWeight: Math.min(2, Math.max(1, Number.isFinite(value.etaWeight) ? value.etaWeight : 1)),
    idleFairnessWeight: Math.min(1, Math.max(0, Number.isFinite(value.idleFairnessWeight) ? value.idleFairnessWeight : 0.25)),
    idleFairnessCapSeconds: Math.min(15, Math.max(0, Number.isFinite(value.idleFairnessCapSeconds) ? value.idleFairnessCapSeconds : 15)),
    acceptancePenaltyCapSeconds: Math.min(2, Math.max(0, Number.isFinite(value.acceptancePenaltyCapSeconds) ? value.acceptancePenaltyCapSeconds : 2)),
    cancellationPenaltyCapSeconds: Math.min(10, Math.max(0, Number.isFinite(value.cancellationPenaltyCapSeconds) ? value.cancellationPenaltyCapSeconds : 10)),
    minimumAcceptanceSamples: Math.min(100, Math.max(5, Math.floor(Number.isFinite(value.minimumAcceptanceSamples) ? value.minimumAcceptanceSamples : 10))),
  };
}

/**
 * ETA remains the dominant term. Configured fairness adjustments are strictly capped
 * (27 seconds at the defaults) and cannot alter service eligibility. Unknown history is neutral.
 */
export function calculateCaptainDispatchCost(
  roadEtaSeconds: number,
  signals: CaptainFairnessSignals = { acceptedOffers: 0, explicitDeclines: 0, avoidableCaptainCancellations: 0, lastIdleStartedAt: null },
  now = new Date(),
  scoringConfig: Partial<CaptainDispatchScoringConfig> = {},
): number {
  if (!Number.isFinite(roadEtaSeconds) || roadEtaSeconds <= 0) return Number.POSITIVE_INFINITY;
  const config = normalizeScoringConfig(scoringConfig);
  const accepted = Math.max(0, Math.floor(signals.acceptedOffers || 0));
  const declined = Math.max(0, Math.floor(signals.explicitDeclines || 0));
  const cancellations = Math.max(0, Math.floor(signals.avoidableCaptainCancellations || 0));
  const decisions = accepted + declined;
  const acceptanceRate = (accepted + 2) / (decisions + 4); // Beta(2,2): neutral prior 0.5.
  const acceptancePenalty = decisions >= config.minimumAcceptanceSamples
    ? (1 - acceptanceRate) * config.acceptancePenaltyCapSeconds
    : 0;
  const cancellationPenalty = Math.min(config.cancellationPenaltyCapSeconds, cancellations * 2);
  const idleSince = signals.lastIdleStartedAt ? new Date(signals.lastIdleStartedAt).getTime() : Number.NaN;
  const idleMinutes = Number.isFinite(idleSince) ? Math.max(0, (now.getTime() - idleSince) / 60_000) : 0;
  const idleFairnessBoost = Math.min(config.idleFairnessCapSeconds, idleMinutes * config.idleFairnessWeight);
  return Number((roadEtaSeconds * config.etaWeight + acceptancePenalty + cancellationPenalty - idleFairnessBoost).toFixed(6));
}


/**
 * Rectangular Hungarian assignment with one private dummy column per job.
 * Invalid edges are never returned; dummy columns represent unassigned jobs.
 * Deterministic iteration order resolves equal-cost ties consistently.
 */
export function hungarianAssignment(
  inputCosts: number[][],
  options: { unassignedCost?: number; invalidCost?: number } = {},
): Array<{ jobIndex: number; captainIndex: number } | null> {
  const jobCount = inputCosts.length;
  if (jobCount === 0) return [];
  const captainCount = Math.max(0, ...inputCosts.map((row) => row.length));
  if (inputCosts.some((row) => row.length !== captainCount)) throw new Error("Cost matrix must be rectangular");

  const unassignedCost = options.unassignedCost ?? 1_000_000;
  const invalidCost = options.invalidCost ?? 1_000_000_000_000;
  const columnCount = captainCount + jobCount; // private-capacity dummy pool
  const n = jobCount;
  const m = columnCount;
  const cost = (i: number, j: number): number => {
    if (j >= captainCount) return unassignedCost + (j - captainCount === i ? 0 : 0.000001 * (j - captainCount + 1));
    const value = inputCosts[i]?.[j];
    return Number.isFinite(value) ? value! + j * 0.0000001 : invalidCost;
  };

  // 1-indexed implementation for n <= m (guaranteed by dummy columns).
  const u = new Array(n + 1).fill(0);
  const v = new Array(m + 1).fill(0);
  const p = new Array(m + 1).fill(0);
  const way = new Array(m + 1).fill(0);

  for (let i = 1; i <= n; i += 1) {
    p[0] = i;
    let j0 = 0;
    const minv = new Array(m + 1).fill(Number.POSITIVE_INFINITY);
    const used = new Array(m + 1).fill(false);
    do {
      used[j0] = true;
      const i0 = p[j0];
      let delta = Number.POSITIVE_INFINITY;
      let j1 = 0;
      for (let j = 1; j <= m; j += 1) {
        if (used[j]) continue;
        const current = cost(i0 - 1, j - 1) - u[i0] - v[j];
        if (current < minv[j]) { minv[j] = current; way[j] = j0; }
        if (minv[j] < delta) { delta = minv[j]; j1 = j; }
      }
      if (!Number.isFinite(delta)) throw new Error("Hungarian solver encountered an impossible matrix");
      for (let j = 0; j <= m; j += 1) {
        if (used[j]) { u[p[j]] += delta; v[j] -= delta; }
        else minv[j] -= delta;
      }
      j0 = j1;
    } while (p[j0] !== 0);
    do {
      const j1 = way[j0];
      p[j0] = p[j1];
      j0 = j1;
    } while (j0 !== 0);
  }

  const assignment = new Array(n).fill(null) as Array<{ jobIndex: number; captainIndex: number } | null>;
  for (let j = 1; j <= m; j += 1) {
    if (p[j] === 0) continue;
    const jobIndex = p[j] - 1;
    const captainIndex = j - 1;
    if (captainIndex < captainCount && Number.isFinite(inputCosts[jobIndex]?.[captainIndex])) {
      assignment[jobIndex] = { jobIndex, captainIndex };
    }
  }
  return assignment;
}

export function scoreAndAssignCaptainBatch(input: {
  jobs: Array<{ id: string }>;
  captains: Array<{ id: string; signals?: CaptainFairnessSignals }>;
  roadEtaSeconds: Array<Array<number | null>>;
  now?: Date;
  scoringConfig?: Partial<CaptainDispatchScoringConfig>;
  directionBonusSeconds?: Array<Array<number | null>>;
}): Array<{ jobId: string; captainId: string } | null> {
  if (input.roadEtaSeconds.length !== input.jobs.length) throw new Error("ETA matrix job count mismatch");
  if (input.roadEtaSeconds.some((row) => row.length !== input.captains.length)) throw new Error("ETA matrix captain count mismatch");
  if (input.directionBonusSeconds && (input.directionBonusSeconds.length !== input.jobs.length || input.directionBonusSeconds.some((row) => row.length !== input.captains.length))) throw new Error("Direction bonus matrix dimensions mismatch");
  const now = input.now ?? new Date();
  const costs = input.roadEtaSeconds.map((row, jobIndex) => row.map((eta, captainIndex) => {
    if (eta == null) return Number.POSITIVE_INFINITY;
    const captain = input.captains[captainIndex];
    if (!captain) return Number.POSITIVE_INFINITY;
    const base = calculateCaptainDispatchCost(eta, captain.signals, now, input.scoringConfig);
    // Direction is a strictly capped, positive-only preference; it cannot rescue a missing route edge.
    const bonus = Math.min(3, Math.max(0, Number(input.directionBonusSeconds?.[jobIndex]?.[captainIndex] ?? 0) || 0));
    return Math.max(0, base - bonus);
  }));
  return hungarianAssignment(costs).map((assignment) => {
    if (!assignment) return null;
    const job = input.jobs[assignment.jobIndex];
    const captain = input.captains[assignment.captainIndex];
    return job && captain ? { jobId: job.id, captainId: captain.id } : null;
  });
}
