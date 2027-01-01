export type RangeUnlockConfigInput = { enabled: boolean; feePaise: number; extendedMaxRadiusKm: number | null };
export type RangeUnlockEligibility = { withinNormalRange: boolean; eligibleForUnlock: boolean; blocked: boolean; feePaise: number };

export function evaluateRangeUnlockEligibility(input: {
  distanceKm: number; normalMaxRadiusKm: number; config: RangeUnlockConfigInput;
}): RangeUnlockEligibility {
  const { distanceKm, normalMaxRadiusKm, config } = input;
  if (![distanceKm, normalMaxRadiusKm].every(Number.isFinite) || distanceKm < 0 || normalMaxRadiusKm <= 0) {
    return { withinNormalRange: false, eligibleForUnlock: false, blocked: true, feePaise: 0 };
  }
  if (distanceKm <= normalMaxRadiusKm) return { withinNormalRange: true, eligibleForUnlock: false, blocked: false, feePaise: 0 };
  const extended = config.enabled && Number.isSafeInteger(config.feePaise) && config.feePaise > 0 &&
    Number.isFinite(config.extendedMaxRadiusKm) && Number(config.extendedMaxRadiusKm) > normalMaxRadiusKm &&
    distanceKm <= Number(config.extendedMaxRadiusKm);
  return { withinNormalRange: false, eligibleForUnlock: extended, blocked: !extended, feePaise: extended ? config.feePaise : 0 };
}

/** Food delivery is prepaid-only. Eligibility depends on verified server state. */
export function isRangeUnlockEarningEligible(input: {
  outcome: "DELIVERED" | "CANCELLED";
  verifiedOutForDelivery: boolean;
  captainHadCustodyAtDeparture: boolean;
}): boolean {
  if (input.outcome !== "DELIVERED" && input.outcome !== "CANCELLED") return false;
  return input.verifiedOutForDelivery && input.captainHadCustodyAtDeparture;
}
