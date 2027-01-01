export const WEEKLY_PAYOUT_TIME_ZONE = "Asia/Kolkata";
export const IST_OFFSET_MINUTES = 330;
export const WEEK_MS = 7 * 24 * 60 * 60 * 1000;

export type WeeklyPayoutStatus =
  | "CALCULATED" | "APPROVED" | "QR_GENERATED" | "PAYMENT_PENDING"
  | "PARTIALLY_PAID" | "PAID" | "ON_HOLD" | "CANCELLED" | "RECONCILIATION_REQUIRED"
  | "FAILED" | "EXPIRED" | "DISPUTED";

/** Converts a YYYY-MM-DD calendar date in Asia/Kolkata into its UTC instant. */
export function istMidnightFromDate(dateText: string): Date {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(dateText)) throw new Error("Week start must be a YYYY-MM-DD date");
  const [yearText, monthText, dayText] = dateText.split("-");
  const year = Number(yearText);
  const month = Number(monthText);
  const day = Number(dayText);
  if (!Number.isInteger(year) || !Number.isInteger(month) || !Number.isInteger(day)) throw new Error("Invalid calendar date");
  const calendar = new Date(Date.UTC(year, month - 1, day));
  if (calendar.getUTCFullYear() !== year || calendar.getUTCMonth() !== month - 1 || calendar.getUTCDate() !== day) {
    throw new Error("Invalid calendar date");
  }
  return new Date(calendar.getTime() - IST_OFFSET_MINUTES * 60_000);
}

/** Monday 00:00 IST through the following Monday 00:00 IST (end-exclusive). */
export function getIstWeekBounds(weekStartDate: string) {
  const startsAt = istMidnightFromDate(weekStartDate);
  const calendar = new Date(`${weekStartDate}T00:00:00.000Z`);
  if (calendar.getUTCDay() !== 1) throw new Error("Settlement week must start on Monday (IST)");
  const endsAt = new Date(startsAt.getTime() + WEEK_MS);
  return { startsAt, endsAt, periodKeyDate: weekStartDate };
}

export function previousClosedIstWeek(now = new Date()) {
  const local = new Date(now.getTime() + IST_OFFSET_MINUTES * 60_000);
  const day = local.getUTCDay();
  const daysSinceMonday = (day + 6) % 7;
  const thisMonday = Date.UTC(local.getUTCFullYear(), local.getUTCMonth(), local.getUTCDate()) - daysSinceMonday * 86_400_000;
  const previousMonday = new Date(thisMonday - WEEK_MS);
  const dateText = `${previousMonday.getUTCFullYear()}-${String(previousMonday.getUTCMonth() + 1).padStart(2, "0")}-${String(previousMonday.getUTCDate()).padStart(2, "0")}`;
  return getIstWeekBounds(dateText);
}

export function deriveWeeklyPayoutStatus(totalPaise: number, paidPaise: number): WeeklyPayoutStatus {
  if (!Number.isSafeInteger(totalPaise) || totalPaise < 0 || !Number.isSafeInteger(paidPaise) || paidPaise < 0 || paidPaise > totalPaise) {
    throw new Error("Invalid weekly payout balance");
  }
  if (totalPaise === 0) return "CALCULATED";
  if (paidPaise === totalPaise) return "PAID";
  if (paidPaise > 0) return "PARTIALLY_PAID";
  return "PAYMENT_PENDING";
}

export function calculateOutstandingPaise(totalPaise: number, paidPaise: number) {
  if (!Number.isSafeInteger(totalPaise) || !Number.isSafeInteger(paidPaise) || totalPaise < 0 || paidPaise < 0 || paidPaise > totalPaise) {
    throw new Error("Invalid weekly payout balance");
  }
  return totalPaise - paidPaise;
}

export function normalizeUtr(value: string) {
  const normalized = value.replace(/[\s-]+/g, "").toUpperCase();
  if (!/^[A-Z0-9]{6,80}$/.test(normalized) || ["SUCCESS", "PAID", "DONE", "CONFIRMED", "PENDING"].includes(normalized)) {
    throw new Error("Enter the actual UTR/UPI transaction reference");
  }
  return normalized;
}

export function isValidPayoutUpiId(value: string) {
  const id = value.trim();
  return id.length >= 5 && id.length <= 100 && /^[a-zA-Z0-9][a-zA-Z0-9._-]{1,80}@[a-zA-Z][a-zA-Z0-9.-]{1,30}$/.test(id);
}

export function amountPaiseToRupees(amountPaise: number) {
  if (!Number.isSafeInteger(amountPaise) || amountPaise <= 0) throw new Error("UPI payment amount must be a positive integer number of paise");
  return `${Math.floor(amountPaise / 100)}.${String(amountPaise % 100).padStart(2, "0")}`;
}

export function buildUpiPaymentUri(input: { upiId: string; beneficiaryName: string; amountPaise: number; reference: string; note: string }) {
  if (!isValidPayoutUpiId(input.upiId)) throw new Error("Invalid beneficiary UPI ID");
  if (!input.beneficiaryName.trim()) throw new Error("Beneficiary name is required");
  if (!/^[A-Za-z0-9_-]{6,35}$/.test(input.reference)) throw new Error("Invalid UPI payout reference");
  const params = new URLSearchParams({
    pa: input.upiId.trim(),
    pn: input.beneficiaryName.trim().slice(0, 80),
    am: amountPaiseToRupees(input.amountPaise),
    cu: "INR",
    tr: input.reference,
    tn: input.note.trim().slice(0, 80),
  });
  return `upi://pay?${params.toString()}`;
}

export function calculateNetPayout(credits: number[], deductions: number[]) {
  const safe = (values: number[]) => values.reduce((sum, amount) => {
    if (!Number.isSafeInteger(amount) || amount < 0) throw new Error("Payout line item must be non-negative integer paise");
    return sum + amount;
  }, 0);
  const creditPaise = safe(credits);
  const deductionPaise = safe(deductions);
  return { creditPaise, deductionPaise, netPaise: creditPaise - deductionPaise };
}

/** Apply current deductions and the previous unpaid debit without creating a negative payment instruction. */
export function calculateRestaurantWeeklyBalance(grossPaise: number, deductionPaise: number, priorCarryForwardDebitPaise: number) {
  for (const amount of [grossPaise, deductionPaise, priorCarryForwardDebitPaise]) {
    if (!Number.isSafeInteger(amount) || amount < 0) throw new Error("Restaurant weekly balance components must be non-negative integer paise");
  }
  const netPaise = grossPaise - deductionPaise - priorCarryForwardDebitPaise;
  return { payablePaise: Math.max(0, netPaise), carryForwardDebitPaise: Math.max(0, -netPaise) };
}

/** Applies a late Restaurant debit without changing already-recorded payments. Excess debt carries forward. */
export function applyLateRefundToRestaurantPayout(payoutAmountPaise: number, paidAmountPaise: number, carryForwardDebitPaise: number, refundLiabilityPaise: number) {
  for (const value of [payoutAmountPaise, paidAmountPaise, carryForwardDebitPaise, refundLiabilityPaise]) {
    if (!Number.isSafeInteger(value) || value < 0) throw new Error("Late refund payout amounts must be non-negative integer paise");
  }
  if (paidAmountPaise > payoutAmountPaise) throw new Error("Recorded payments cannot exceed the current payout amount");
  const rawNextAmountPaise = payoutAmountPaise - refundLiabilityPaise;
  const carryForwardDeltaPaise = Math.max(0, paidAmountPaise - rawNextAmountPaise);
  const nextPayoutAmountPaise = Math.max(paidAmountPaise, rawNextAmountPaise, 0);
  return {
    payoutAmountPaise: nextPayoutAmountPaise,
    outstandingPaise: nextPayoutAmountPaise - paidAmountPaise,
    carryForwardDebitPaise: carryForwardDebitPaise + carryForwardDeltaPaise,
    carryForwardDeltaPaise,
  };
}

/** Rider payout eligibility is limited to finalized, unpaid incentive rewards. */
export function isEligibleWeeklyCaptainIncentive(input: { status: string; weeklyPayoutId?: unknown; earnedAt: Date | string; readyAt?: Date | string | null; startsAt: Date; endsAt: Date; disputed?: boolean }) {
  // readyAt is when all funding/eligibility conditions were actually met. This
  // routes delayed completions into the next eligible payout week, not back into
  // a statement that may already have been generated or paid.
  const eligibleAt = new Date(input.readyAt ?? input.earnedAt).getTime();
  return input.status === "READY_FOR_CAPTAIN_PAYOUT" && !input.weeklyPayoutId && !input.disputed
    && Number.isFinite(eligibleAt) && eligibleAt >= input.startsAt.getTime() && eligibleAt < input.endsAt.getTime();
}


/** Server-configured lifetime for an application-side UPI QR reference. This cannot revoke a QR already copied into an external UPI app. */
export function getWeeklyPayoutQrExpiry(now = new Date(), ttlMinutes = Number(process.env.WEEKLY_PAYOUT_QR_TTL_MINUTES ?? 15)) {
  const safeMinutes = Number.isFinite(ttlMinutes) ? Math.min(24 * 60, Math.max(1, Math.floor(ttlMinutes))) : 15;
  return new Date(now.getTime() + safeMinutes * 60_000);
}

export function isWeeklyPayoutQrExpired(expiresAt: Date | string | null | undefined, now = new Date()) {
  if (!expiresAt) return true;
  const timestamp = new Date(expiresAt).getTime();
  return !Number.isFinite(timestamp) || timestamp <= now.getTime();
}

export function canApproveWeeklyPayout(input: { status: string; payoutAmountPaise: number; outstandingPaise: number; pendingReconciliationCount?: number }) {
  return ["CALCULATED", "PAYMENT_PENDING", "PARTIALLY_PAID"].includes(input.status)
    && Number.isSafeInteger(input.payoutAmountPaise) && input.payoutAmountPaise > 0
    && Number.isSafeInteger(input.outstandingPaise) && input.outstandingPaise > 0
    && Number(input.pendingReconciliationCount ?? 0) === 0;
}

export function getWeeklyPayoutStatusAfterQrClose(input: { payoutAmountPaise?: number; paidAmountPaise: number; approvedAt?: Date | string | null; approvedBy?: unknown }) {
  if (Number.isSafeInteger(input.payoutAmountPaise) && Number(input.payoutAmountPaise) > 0 && input.paidAmountPaise >= Number(input.payoutAmountPaise)) return "PAID" as const;
  if (input.paidAmountPaise > 0) return "PARTIALLY_PAID" as const;
  return input.approvedAt && input.approvedBy ? "APPROVED" as const : "CALCULATED" as const;
}

export function isWeeklyPayoutApproved(input: { status: string; approvedAt?: Date | string | null; approvedBy?: unknown }) {
  return Boolean(input.approvedAt && input.approvedBy)
    && ["APPROVED", "QR_GENERATED", "PAYMENT_PENDING", "PARTIALLY_PAID"].includes(input.status);
}

export function isWeeklyPayoutQrUsable(input: { reference?: string | null; status?: string | null; expiresAt?: Date | string | null }, now = new Date(), requestedReference?: string | null) {
  return Boolean(input.reference) && input.status === "ACTIVE"
    && !isWeeklyPayoutQrExpired(input.expiresAt, now)
    && (!requestedReference || requestedReference === input.reference);
}

/** Validate a manual payout confirmation against the exact currently-active QR snapshot.
 * Partial transfers are allowed, but the QR must still represent the payout's full
 * current outstanding balance; after any partial transfer that QR is superseded.
 */
export function validateWeeklyPayoutQrPayment(input: {
  requestedReference?: unknown;
  payoutId: string;
  qrPayoutId?: string | null;
  qr?: { reference?: string | null; status?: string | null; expiresAt?: Date | string | null; amountPaise?: number; upiIdSnapshot?: string | null; beneficiaryNameSnapshot?: string | null } | null;
  now?: Date;
  paymentAmountPaise: number;
  outstandingPaise: number;
  expectedUpiId: string;
  expectedBeneficiaryName: string;
  alreadyUsed?: boolean;
}): string | null {
  if (typeof input.requestedReference !== "string" || !input.requestedReference.trim()) return "PAYOUT_QR_REFERENCE_REQUIRED";
  const requestedReference = input.requestedReference.trim();
  if (!/^BLW[A-Z0-9]{8,40}$/.test(requestedReference)) return "PAYOUT_QR_REFERENCE_INVALID";
  if (!input.qr) return "PAYOUT_QR_REFERENCE_UNKNOWN";
  if (input.qr.reference !== requestedReference) return "PAYOUT_QR_REFERENCE_UNKNOWN";
  if (!input.qrPayoutId || input.qrPayoutId !== input.payoutId) return "PAYOUT_QR_PAYOUT_MISMATCH";
  if (!input.expectedUpiId || !input.expectedBeneficiaryName
    || input.qr.upiIdSnapshot !== input.expectedUpiId
    || input.qr.beneficiaryNameSnapshot !== input.expectedBeneficiaryName) return "PAYOUT_QR_BENEFICIARY_MISMATCH";
  if (input.alreadyUsed) return "PAYOUT_QR_ALREADY_USED";
  if (input.qr.status === "EXPIRED" || isWeeklyPayoutQrExpired(input.qr.expiresAt, input.now ?? new Date())) return "PAYOUT_QR_EXPIRED";
  if (input.qr.status === "CANCELLED") return "PAYOUT_QR_CANCELLED";
  if (input.qr.status === "SUPERSEDED") return "PAYOUT_QR_SUPERSEDED";
  if (input.qr.status === "USED") return "PAYOUT_QR_ALREADY_USED";
  if (input.qr.status !== "ACTIVE") return "PAYOUT_QR_NOT_ACTIVE";
  if (!Number.isSafeInteger(input.qr.amountPaise) || Number(input.qr.amountPaise) <= 0
    || !Number.isSafeInteger(input.outstandingPaise) || input.outstandingPaise <= 0
    || Number(input.qr.amountPaise) !== input.outstandingPaise) return "PAYOUT_QR_AMOUNT_MISMATCH";
  if (!Number.isSafeInteger(input.paymentAmountPaise) || input.paymentAmountPaise <= 0
    || input.paymentAmountPaise > Number(input.qr.amountPaise)
    || input.paymentAmountPaise > input.outstandingPaise) return "PAYOUT_AMOUNT_EXCEEDS_OUTSTANDING";
  return null;
}

/** Allocate a confirmed Captain payment to the oldest unpaid incentive slices. */
export function planCaptainPaymentAllocations(paymentAmountPaise: number, allocations: Array<{ id: string; rewardId: string; amountPaise: number; paidAmountPaise?: number }>) {
  if (!Number.isSafeInteger(paymentAmountPaise) || paymentAmountPaise <= 0) throw new Error("Payment amount must be positive integer paise");
  let remaining = paymentAmountPaise;
  const result: Array<{ allocationId: string; rewardId: string; amountPaise: number }> = [];
  for (const item of allocations) {
    const amount = Number(item.amountPaise);
    const paid = Number(item.paidAmountPaise ?? 0);
    if (!Number.isSafeInteger(amount) || !Number.isSafeInteger(paid) || amount < 0 || paid < 0 || paid > amount) throw new Error("Invalid Captain incentive allocation balance");
    const available = amount - paid;
    const chunk = Math.min(remaining, available);
    if (chunk > 0) { result.push({ allocationId: item.id, rewardId: item.rewardId, amountPaise: chunk }); remaining -= chunk; }
    if (remaining === 0) break;
  }
  if (remaining > 0) throw new Error("Captain incentive allocations do not cover the confirmed payment");
  return result;
}

/** Reverse only the unpaid-to-reverse portions of allocations from one original payment. */
export function planCaptainPaymentReversal(reversalAmountPaise: number, paidAllocations: Array<{ id: string; allocationId: string; rewardId: string; amountPaise: number }>, priorReversals: Array<{ originalAllocationId: string; amountPaise: number }> = []) {
  if (!Number.isSafeInteger(reversalAmountPaise) || reversalAmountPaise <= 0) throw new Error("Reversal amount must be positive integer paise");
  const reversedByAllocation = new Map<string, number>();
  for (const item of priorReversals) {
    if (!item.originalAllocationId || !Number.isSafeInteger(item.amountPaise) || item.amountPaise <= 0) throw new Error("Invalid prior payment allocation reversal");
    reversedByAllocation.set(item.originalAllocationId, (reversedByAllocation.get(item.originalAllocationId) ?? 0) + item.amountPaise);
  }
  let remaining = reversalAmountPaise;
  const seenPaymentAllocations = new Set<string>();
  const result: Array<{ paidAllocationId: string; allocationId: string; rewardId: string; amountPaise: number }> = [];
  for (const item of paidAllocations) {
    if (!item.id || !item.allocationId || !item.rewardId || seenPaymentAllocations.has(item.id) || !Number.isSafeInteger(item.amountPaise) || item.amountPaise <= 0) throw new Error("Invalid or duplicate payment allocation reversal source");
    seenPaymentAllocations.add(item.id);
    const alreadyReversed = reversedByAllocation.get(item.id) ?? 0;
    const available = item.amountPaise - alreadyReversed;
    if (!Number.isSafeInteger(available) || available < 0) throw new Error("Invalid payment allocation reversal balance");
    const chunk = Math.min(remaining, available);
    if (chunk > 0) { result.push({ paidAllocationId: item.id, allocationId: item.allocationId, rewardId: item.rewardId, amountPaise: chunk }); remaining -= chunk; }
    if (remaining === 0) break;
  }
  if (remaining > 0) throw new Error("Reversal exceeds the unreversed allocations of this payment");
  return result;
}

export function isInSettlementWeek(eventAt: Date | string, startsAt: Date, endsAt: Date) {
  const timestamp = new Date(eventAt).getTime();
  return Number.isFinite(timestamp) && timestamp >= startsAt.getTime() && timestamp < endsAt.getTime();
}
