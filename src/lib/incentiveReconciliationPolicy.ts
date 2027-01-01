import { deriveSettlementStatus } from "../services/settlement.service.js";

export type RewardEarnedLedgerIdentity = {
  rewardId?: unknown;
  restaurantId?: unknown;
  captainId?: unknown;
  offerId?: unknown;
};

export type RewardIdentity = {
  _id?: unknown;
  restaurantId?: unknown;
  captainId?: unknown;
  offerId?: unknown;
};

function sameReference(left: unknown, right: unknown): boolean {
  if (left == null || right == null) return left == null && right == null;
  return String(left) === String(right);
}

/** Returns all reverse-link integrity failures for one REWARD_EARNED ledger row. */
export function rewardEarnedLedgerMismatchReasons(ledger: RewardEarnedLedgerIdentity, reward: RewardIdentity | null) {
  const reasons: string[] = [];
  if (ledger.rewardId == null) {
    reasons.push("MISSING_REWARD_ID");
    return reasons;
  }
  if (!reward) {
    reasons.push("REWARD_NOT_FOUND");
    return reasons;
  }
  if (!sameReference(ledger.restaurantId, reward.restaurantId)) reasons.push("RESTAURANT_ID_MISMATCH");
  if (!sameReference(ledger.captainId, reward.captainId)) reasons.push("CAPTAIN_ID_MISMATCH");
  // Compare offer references whenever either side has an offer. This also catches a
  // missing ledger offerId for a reward that belongs to an offer (and vice versa).
  if ((ledger.offerId != null || reward.offerId != null) && !sameReference(ledger.offerId, reward.offerId)) {
    reasons.push("OFFER_ID_MISMATCH");
  }
  return reasons;
}

/**
 * Processes an already deterministically sorted async cursor without materializing it.
 * Only the requested page is retained; mismatchCount covers the complete cursor.
 */
export async function collectMismatchedCursorPage<T>(
  cursor: AsyncIterable<T>,
  page: number,
  limit: number,
  isMismatch: (item: T) => boolean,
): Promise<{ mismatchCount: number; items: T[]; hasMore: boolean }> {
  const safePage = Number.isSafeInteger(page) && page > 0 ? page : 1;
  const safeLimit = Number.isSafeInteger(limit) && limit > 0 ? limit : 50;
  const requestedOffset = (safePage - 1) * safeLimit;
  const offset = Number.isSafeInteger(requestedOffset) ? requestedOffset : Number.MAX_SAFE_INTEGER;
  const items: T[] = [];
  let mismatchCount = 0;
  for await (const item of cursor) {
    if (!isMismatch(item)) continue;
    if (mismatchCount >= offset && mismatchCount < offset + safeLimit) items.push(item);
    mismatchCount += 1;
  }
  return { mismatchCount, items, hasMore: offset + items.length < mismatchCount };
}

export type FinancialReconciliationCheck = {
  checkType: string;
  status: "RECONCILED" | "MISMATCH";
  expectedAmountPaise: number;
  actualAmountPaise: number;
  differencePaise: number;
  expectedCount?: number;
  actualCount?: number;
  differenceCount?: number;
  references: Record<string, string | null>;
  details?: Record<string, unknown>;
};

type FinancialReconciliationCheckInput = Omit<FinancialReconciliationCheck, "status" | "differencePaise" | "differenceCount"> & {
  forceMismatch?: boolean;
};

export function makeFinancialReconciliationCheck(input: FinancialReconciliationCheckInput): FinancialReconciliationCheck {
  const { expectedAmountPaise, actualAmountPaise, forceMismatch = false } = input;
  if (![expectedAmountPaise, actualAmountPaise].every(Number.isSafeInteger)) {
    throw new Error("Financial reconciliation amounts must be safe integer paise values");
  }
  const differencePaise = actualAmountPaise - expectedAmountPaise;
  if (!Number.isSafeInteger(differencePaise)) throw new Error("Financial reconciliation difference exceeds safe integer paise range");
  let differenceCount: number | undefined;
  if (input.expectedCount !== undefined || input.actualCount !== undefined) {
    const expectedCount = input.expectedCount;
    const actualCount = input.actualCount;
    if (typeof expectedCount !== "number" || typeof actualCount !== "number" ||
        !Number.isSafeInteger(expectedCount) || !Number.isSafeInteger(actualCount)) {
      throw new Error("Financial reconciliation record counts must be safe integers");
    }
    differenceCount = actualCount - expectedCount;
    if (!Number.isSafeInteger(differenceCount)) throw new Error("Financial reconciliation count difference is unsafe");
  }
  const { forceMismatch: _forceMismatch, ...rest } = input;
  return {
    ...rest,
    differencePaise,
    ...(differenceCount === undefined ? {} : { differenceCount }),
    status: forceMismatch || differencePaise !== 0 || (differenceCount !== undefined && differenceCount !== 0) ? "MISMATCH" : "RECONCILED",
  };
}

export type RewardEarnedLedgerEntry = {
  restaurantDebitPaise?: number | null;
  captainCreditPaise?: number | null;
};

/** Independently reconciles one reward's expected earned-ledger entry. */
export function reconcileRewardEarnedLedger(rewardAmountPaise: number, entries: RewardEarnedLedgerEntry[]) {
  if (!Number.isSafeInteger(rewardAmountPaise) || rewardAmountPaise <= 0) {
    throw new Error("Reward amount must be positive integer paise");
  }
  const debitValues = entries.map((entry) => entry.restaurantDebitPaise ?? 0);
  const creditValues = entries.map((entry) => entry.captainCreditPaise ?? 0);
  if (![...debitValues, ...creditValues].every((value) => Number.isSafeInteger(value) && value >= 0)) {
    throw new Error("Earned-ledger debit and credit values must be non-negative integer paise");
  }
  const restaurantDebitPaise = debitValues.reduce((sum, value) => sum + value, 0);
  const captainCreditPaise = creditValues.reduce((sum, value) => sum + value, 0);
  if (!Number.isSafeInteger(restaurantDebitPaise) || !Number.isSafeInteger(captainCreditPaise)) {
    throw new Error("Earned-ledger totals exceed safe integer paise range");
  }
  const ledgerCount = entries.length;
  const ledgerCountMismatch = ledgerCount !== 1;
  return {
    expectedRestaurantDebitPaise: rewardAmountPaise,
    actualRestaurantDebitPaise: restaurantDebitPaise,
    expectedCaptainCreditPaise: rewardAmountPaise,
    actualCaptainCreditPaise: captainCreditPaise,
    expectedLedgerCount: 1,
    actualLedgerCount: ledgerCount,
    ledgerCountMismatch,
    restaurantDebitMismatch: ledgerCountMismatch || restaurantDebitPaise !== rewardAmountPaise,
    captainCreditMismatch: ledgerCountMismatch || captainCreditPaise !== rewardAmountPaise,
  };
}

export function reconcileSettlementStatus(input: {
  actualStatus: string;
  paidAmountPaise: number;
  payablePaise: number;
  paymentRecordTotalPaise: number;
}) {
  const { paidAmountPaise, payablePaise, paymentRecordTotalPaise } = input;
  if (![paidAmountPaise, payablePaise, paymentRecordTotalPaise].every(Number.isSafeInteger) ||
      paidAmountPaise < 0 || payablePaise < 0 || paymentRecordTotalPaise < 0) {
    throw new Error("Settlement reconciliation values must be non-negative integer paise");
  }
  let expectedStatus: string;
  try {
    expectedStatus = deriveSettlementStatus(paidAmountPaise, payablePaise);
  } catch {
    expectedStatus = "INVALID_BALANCE";
  }
  return {
    expectedStatus,
    actualStatus: input.actualStatus,
    statusMismatch: input.actualStatus !== expectedStatus,
    expectedPaymentRecordPaise: paidAmountPaise,
    actualPaymentRecordPaise: paymentRecordTotalPaise,
    paymentRecordDifferencePaise: paymentRecordTotalPaise - paidAmountPaise,
    paymentRecordMismatch: paymentRecordTotalPaise !== paidAmountPaise,
  };
}

export function expectedOfferBudget(input: {
  rewardEarnedLedgerPaise: number;
  signedAdjustmentPaise: number;
  payoutRecordsPaise: number;
}) {
  const values = [input.rewardEarnedLedgerPaise, input.signedAdjustmentPaise, input.payoutRecordsPaise];
  if (!values.every(Number.isSafeInteger) || input.rewardEarnedLedgerPaise < 0 || input.payoutRecordsPaise < 0) {
    throw new Error("Offer budget reconciliation inputs must be integer paise values");
  }
  return {
    allocatedPaise: input.rewardEarnedLedgerPaise + input.signedAdjustmentPaise,
    paidPaise: input.payoutRecordsPaise,
  };
}
