export type RangeUnlockPayoutRecord = { amountPaise: number; _id?: unknown };

/** Derives payout state exclusively from immutable payout confirmations. */
export function deriveRangeUnlockPayoutState(earningPaise: number, payouts: RangeUnlockPayoutRecord[]) {
  if (!Number.isSafeInteger(earningPaise) || earningPaise <= 0) throw new Error("Range Unlock earning amount must be a positive integer number of paise");
  if (payouts.length > 1) throw new Error("A Range Unlock earning cannot be included in more than one payout");
  if (!payouts.length) return { status: "OUTSTANDING" as const, paidPaise: 0, outstandingPaise: earningPaise };
  const paidPaise = Number(payouts[0]?.amountPaise);
  if (!Number.isSafeInteger(paidPaise) || paidPaise !== earningPaise) throw new Error("A Range Unlock payout must match the full immutable earning amount; partial payouts are not supported");
  return { status: "PAID" as const, paidPaise, outstandingPaise: 0 };
}
