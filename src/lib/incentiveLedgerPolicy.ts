export function buildSettlementReleasedLedgerEntry(allocation: {
  _id: unknown;
  restaurantId: unknown;
  outletId: unknown;
  offerId: unknown;
  rewardId: unknown;
  captainId: unknown;
  settlementId: unknown;
  amountPaise: number;
}) {
  return {
    operationKey: `incentive:settlement-released:${String(allocation._id)}`,
    entryType: "RESTAURANT_SETTLEMENT_RELEASED" as const,
    restaurantId: allocation.restaurantId,
    outletId: allocation.outletId,
    offerId: allocation.offerId,
    rewardId: allocation.rewardId,
    captainId: allocation.captainId,
    settlementId: allocation.settlementId,
    amountPaise: allocation.amountPaise,
    settlementFundingPaise: allocation.amountPaise,
    note: "Restaurant settlement fully paid; allocated incentive funding released to the Captain incentive liability.",
  };
}

export function buildIncentiveLedgerScopeMatch(restaurantId: unknown, outletId: unknown, restaurantWide: boolean) {
  return restaurantWide ? { restaurantId } : { restaurantId, outletId };
}


export function buildIncentiveAllocationScopeMatch(restaurantId: unknown, outletId: unknown, restaurantWide: boolean) {
  return restaurantWide ? { restaurantId } : { restaurantId, outletId };
}
