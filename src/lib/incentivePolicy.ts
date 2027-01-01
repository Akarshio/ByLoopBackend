export type IncentiveFrequency = "DAILY" | "WEEKLY" | "MONTHLY" | "ONE_TIME";

export type IncentivePeriod = {
  periodKey: string;
  startsAt: Date;
  endsAt: Date;
};

function zonedParts(date: Date, timeZone: string) {
  const parts = new Intl.DateTimeFormat("en-US", {
    timeZone,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  }).formatToParts(date);
  const read = (type: string) => Number(parts.find((part) => part.type === type)?.value);
  return { year: read("year"), month: read("month"), day: read("day") };
}

function localMidnightToUtc(year: number, month: number, day: number, timeZone: string) {
  // Resolve local midnight without assuming a fixed UTC offset. This also works
  // for regions with daylight-saving transitions.
  const target = Date.UTC(year, month - 1, day, 0, 0, 0, 0);
  let guess = target;
  for (let i = 0; i < 4; i += 1) {
    const actual = new Date(guess);
    const parts = new Intl.DateTimeFormat("en-US", {
      timeZone,
      year: "numeric",
      month: "2-digit",
      day: "2-digit",
      hour: "2-digit",
      minute: "2-digit",
      second: "2-digit",
      hourCycle: "h23",
    }).formatToParts(actual);
    const value = (type: string) => Number(parts.find((part) => part.type === type)?.value);
    const represented = Date.UTC(value("year"), value("month") - 1, value("day"), value("hour"), value("minute"), value("second"));
    const delta = target - represented;
    guess += delta;
    if (delta === 0) break;
  }
  return new Date(guess);
}

function addLocalDays(year: number, month: number, day: number, days: number) {
  const date = new Date(Date.UTC(year, month - 1, day + days));
  return { year: date.getUTCFullYear(), month: date.getUTCMonth() + 1, day: date.getUTCDate() };
}

export function getIncentivePeriod(
  at: Date,
  frequency: IncentiveFrequency,
  timeZone = "Asia/Kolkata",
  offerStartsAt?: Date,
  offerEndsAt?: Date,
): IncentivePeriod {
  if (!Number.isFinite(at.getTime())) throw new Error("Invalid incentive event date");
  if (frequency === "ONE_TIME") {
    return {
      periodKey: "ONE_TIME",
      startsAt: offerStartsAt ? new Date(offerStartsAt) : new Date(0),
      endsAt: offerEndsAt ? new Date(offerEndsAt) : new Date("9999-12-31T23:59:59.999Z"),
    };
  }

  const local = zonedParts(at, timeZone);
  if (frequency === "DAILY") {
    const next = addLocalDays(local.year, local.month, local.day, 1);
    return {
      periodKey: `D:${local.year}-${String(local.month).padStart(2, "0")}-${String(local.day).padStart(2, "0")}`,
      startsAt: localMidnightToUtc(local.year, local.month, local.day, timeZone),
      endsAt: localMidnightToUtc(next.year, next.month, next.day, timeZone),
    };
  }
  if (frequency === "WEEKLY") {
    const weekday = new Date(Date.UTC(local.year, local.month - 1, local.day)).getUTCDay();
    const monday = addLocalDays(local.year, local.month, local.day, -((weekday + 6) % 7));
    const nextMonday = addLocalDays(monday.year, monday.month, monday.day, 7);
    return {
      periodKey: `W:${monday.year}-${String(monday.month).padStart(2, "0")}-${String(monday.day).padStart(2, "0")}`,
      startsAt: localMidnightToUtc(monday.year, monday.month, monday.day, timeZone),
      endsAt: localMidnightToUtc(nextMonday.year, nextMonday.month, nextMonday.day, timeZone),
    };
  }
  if (frequency === "MONTHLY") {
    const nextMonth = local.month === 12 ? { year: local.year + 1, month: 1 } : { year: local.year, month: local.month + 1 };
    return {
      periodKey: `M:${local.year}-${String(local.month).padStart(2, "0")}`,
      startsAt: localMidnightToUtc(local.year, local.month, 1, timeZone),
      endsAt: localMidnightToUtc(nextMonth.year, nextMonth.month, 1, timeZone),
    };
  }
  throw new Error("Unsupported incentive frequency");
}


export function shouldTrackIncentiveDelivery(progress: { rewardId?: unknown; status?: string } | null | undefined) {
  if (!progress) return true;
  if (progress.rewardId) return false;
  return !["BUDGET_EXHAUSTED", "CAP_REACHED"].includes(progress.status ?? "");
}

export function calculateIncentiveAward(input: {
  configuredRewardPaise: number;
  maxRewardPerCaptainPaise: number;
  captainAllocatedPaise: number;
  budgetAvailablePaise: number;
}) {
  const values = [input.configuredRewardPaise, input.maxRewardPerCaptainPaise, input.captainAllocatedPaise, input.budgetAvailablePaise];
  if (!values.every(Number.isSafeInteger) || input.configuredRewardPaise <= 0 || input.maxRewardPerCaptainPaise <= 0 || input.captainAllocatedPaise < 0 || input.budgetAvailablePaise < 0) {
    throw new Error("Invalid incentive allocation amounts");
  }
  const captainRemainingPaise = Math.max(0, input.maxRewardPerCaptainPaise - input.captainAllocatedPaise);
  const capSufficient = captainRemainingPaise >= input.configuredRewardPaise;
  const budgetSufficient = input.budgetAvailablePaise >= input.configuredRewardPaise;
  const eligible = capSufficient && budgetSufficient;
  return {
    rewardPaise: eligible ? input.configuredRewardPaise : 0,
    configuredRewardPaise: input.configuredRewardPaise,
    captainRemainingPaise,
    capSufficient,
    budgetSufficient,
    eligible,
    reason: !capSufficient ? "CAP_REACHED" as const : !budgetSufficient ? "BUDGET_EXHAUSTED" as const : null,
  };
}

export type IncentiveFundingCandidate = { rewardId: string; offerId: string; remainingPaise: number };
export function planIncentiveSettlementAllocations(candidates: IncentiveFundingCandidate[], availablePaise: number) {
  if (!Number.isSafeInteger(availablePaise) || availablePaise < 0) throw new Error("Invalid incentive settlement capacity");
  let remainingCapacity = availablePaise;
  const allocations: Array<{ rewardId: string; offerId: string; amountPaise: number }> = [];
  for (const candidate of candidates) {
    if (!Number.isSafeInteger(candidate.remainingPaise) || candidate.remainingPaise < 0) throw new Error("Invalid outstanding incentive reward");
    if (remainingCapacity <= 0) break;
    const amountPaise = Math.min(candidate.remainingPaise, remainingCapacity);
    if (amountPaise > 0) {
      allocations.push({ rewardId: candidate.rewardId, offerId: candidate.offerId, amountPaise });
      remainingCapacity -= amountPaise;
    }
  }
  return { allocations, allocatedPaise: availablePaise - remainingCapacity, remainingCapacityPaise: remainingCapacity };
}


export function deriveRewardStatusAfterDispute(input: { amountPaise: number; allocatedPaise: number; fundedPaise: number }) {
  if (![input.amountPaise, input.allocatedPaise, input.fundedPaise].every(Number.isSafeInteger) || input.amountPaise <= 0 || input.allocatedPaise < 0 || input.fundedPaise < 0) {
    throw new Error("Invalid incentive reward funding state");
  }
  if (input.fundedPaise >= input.amountPaise) return "READY_FOR_CAPTAIN_PAYOUT" as const;
  if (input.allocatedPaise > 0 || input.fundedPaise > 0) return "PENDING_RESTAURANT_SETTLEMENT" as const;
  return "EARNED" as const;
}
