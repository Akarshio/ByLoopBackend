import test from "node:test";
import assert from "node:assert/strict";
import {
  amountPaiseToRupees, buildUpiPaymentUri, calculateNetPayout, calculateOutstandingPaise,
  deriveWeeklyPayoutStatus, getIstWeekBounds, isValidPayoutUpiId, normalizeUtr, previousClosedIstWeek, calculateRestaurantWeeklyBalance, isEligibleWeeklyCaptainIncentive, getWeeklyPayoutQrExpiry, isWeeklyPayoutQrExpired, isWeeklyPayoutApproved, isWeeklyPayoutQrUsable, canApproveWeeklyPayout, getWeeklyPayoutStatusAfterQrClose, planCaptainPaymentAllocations, planCaptainPaymentReversal, isInSettlementWeek, applyLateRefundToRestaurantPayout, validateWeeklyPayoutQrPayment,
} from "../lib/weeklyPayoutPolicy.js";

test("IST week bounds use Monday 00:00 through following Monday exclusive", () => {
  const week = getIstWeekBounds("2026-12-28");
  assert.equal(week.startsAt.toISOString(), "2026-12-27T18:30:00.000Z");
  assert.equal(week.endsAt.toISOString(), "2027-01-03T18:30:00.000Z");
});

test("week start rejects non-Monday and invalid calendar dates", () => {
  assert.throws(() => getIstWeekBounds("2026-12-29"), /Monday/);
  assert.throws(() => getIstWeekBounds("2026-02-30"), /Invalid calendar/);
});

test("previous closed week is calculated in IST across UTC date boundaries", () => {
  const bounds = previousClosedIstWeek(new Date("2026-12-30T02:30:00.000Z"));
  assert.equal(bounds.startsAt.toISOString(), "2026-12-20T18:30:00.000Z");
  assert.equal(bounds.endsAt.toISOString(), "2026-12-27T18:30:00.000Z");
});

test("payout balances distinguish zero, pending, partial and paid", () => {
  assert.equal(deriveWeeklyPayoutStatus(0, 0), "CALCULATED");
  assert.equal(deriveWeeklyPayoutStatus(5000, 0), "PAYMENT_PENDING");
  assert.equal(deriveWeeklyPayoutStatus(5000, 2000), "PARTIALLY_PAID");
  assert.equal(deriveWeeklyPayoutStatus(5000, 5000), "PAID");
  assert.equal(calculateOutstandingPaise(5000, 2000), 3000);
  assert.throws(() => calculateOutstandingPaise(5000, 6000), /Invalid weekly payout/);
});

test("net payout totals use integer paise and keep deductions separate", () => {
  assert.deepEqual(calculateNetPayout([5000000, 20000], [500000, 200000, 15000]), {
    creditPaise: 5020000, deductionPaise: 715000, netPaise: 4305000,
  });
  assert.throws(() => calculateNetPayout([10.5], []), /integer paise/);
});

test("UPI beneficiary validation and URI encoding", () => {
  assert.equal(isValidPayoutUpiId("owner.name@okaxis"), true);
  assert.equal(isValidPayoutUpiId("not an upi"), false);
  assert.equal(amountPaiseToRupees(12345), "123.45");
  const uri = buildUpiPaymentUri({ upiId: "owner.name@okaxis", beneficiaryName: "Restaurant ABC & Sons", amountPaise: 12345, reference: "BLWP123456789", note: "Weekly Restaurant Payout" });
  const parsed = new URL(uri);
  assert.equal(parsed.protocol, "upi:");
  assert.equal(parsed.searchParams.get("pa"), "owner.name@okaxis");
  assert.equal(parsed.searchParams.get("pn"), "Restaurant ABC & Sons");
  assert.equal(parsed.searchParams.get("am"), "123.45");
  assert.equal(parsed.searchParams.get("cu"), "INR");
});

test("UTR normalization rejects placeholders and accepts real-looking references", () => {
  assert.equal(normalizeUtr(" 1234 5678 9012 "), "123456789012");
  assert.throws(() => normalizeUtr("SUCCESS"), /actual UTR/);
  assert.throws(() => normalizeUtr(""), /actual UTR/);
});

test("Restaurant weekly debits carry forward without creating negative UPI amounts", () => {
  assert.deepEqual(calculateRestaurantWeeklyBalance(50000, 12000, 3000), { payablePaise: 35000, carryForwardDebitPaise: 0 });
  assert.deepEqual(calculateRestaurantWeeklyBalance(10000, 8000, 5000), { payablePaise: 0, carryForwardDebitPaise: 3000 });
  assert.deepEqual(calculateRestaurantWeeklyBalance(0, 0, 0), { payablePaise: 0, carryForwardDebitPaise: 0 });
  assert.throws(() => calculateRestaurantWeeklyBalance(1.2, 0, 0), /integer paise/);
});

test("Captain weekly payout admits only earned, ready, unreserved and undisputed incentives within the IST week", () => {
  const startsAt = new Date("2026-12-27T18:30:00.000Z");
  const endsAt = new Date("2027-01-03T18:30:00.000Z");
  const eligible = { status: "READY_FOR_CAPTAIN_PAYOUT", earnedAt: "2026-12-31T12:00:00.000Z", startsAt, endsAt };
  assert.equal(isEligibleWeeklyCaptainIncentive(eligible), true);
  assert.equal(isEligibleWeeklyCaptainIncentive({ ...eligible, status: "PENDING_RESTAURANT_SETTLEMENT" }), false);
  assert.equal(isEligibleWeeklyCaptainIncentive({ ...eligible, weeklyPayoutId: "reserved" }), false);
  assert.equal(isEligibleWeeklyCaptainIncentive({ ...eligible, disputed: true }), false);
  assert.equal(isEligibleWeeklyCaptainIncentive({ ...eligible, earnedAt: endsAt.toISOString() }), false);
  // A reward earned last week but only funded/eligible this week belongs to this week's Admin payout.
  assert.equal(isEligibleWeeklyCaptainIncentive({ ...eligible, earnedAt: "2026-12-26T10:00:00.000Z", readyAt: startsAt }), true);
  assert.equal(isEligibleWeeklyCaptainIncentive({ ...eligible, earnedAt: "2026-12-26T10:00:00.000Z", readyAt: endsAt }), false);
});


test("restaurant settlement event date bounds are start-inclusive and end-exclusive", () => {
  const { startsAt, endsAt } = getIstWeekBounds("2026-12-28");
  assert.equal(isInSettlementWeek(startsAt, startsAt, endsAt), true);
  assert.equal(isInSettlementWeek(new Date(endsAt.getTime() - 1), startsAt, endsAt), true);
  assert.equal(isInSettlementWeek(endsAt, startsAt, endsAt), false);
  assert.equal(isInSettlementWeek(new Date(startsAt.getTime() - 1), startsAt, endsAt), false);
});

test("QR expiry is server-time based and configurable", () => {
  const now = new Date("2026-12-30T00:00:00.000Z");
  const expiresAt = getWeeklyPayoutQrExpiry(now, 20);
  assert.equal(expiresAt.toISOString(), "2026-12-30T00:20:00.000Z");
  assert.equal(isWeeklyPayoutQrExpired(expiresAt, now), false);
  assert.equal(isWeeklyPayoutQrExpired(expiresAt, new Date(expiresAt.getTime())), true);
  assert.equal(isWeeklyPayoutQrExpired(undefined, now), true);
});

test("QR generation requires an explicit backend approval record", () => {
  assert.equal(isWeeklyPayoutApproved({ status: "PAYMENT_PENDING" }), false);
  assert.equal(isWeeklyPayoutApproved({ status: "CALCULATED", approvedAt: new Date(), approvedBy: "admin" }), false);
  assert.equal(isWeeklyPayoutApproved({ status: "PARTIALLY_PAID", approvedAt: new Date(), approvedBy: "admin" }), true);
});

test("Captain partial payments are allocated against only the unpaid incentive slices", () => {
  const allocation = planCaptainPaymentAllocations(1000, [
    { id: "a", rewardId: "r1", amountPaise: 700, paidAmountPaise: 0 },
    { id: "b", rewardId: "r2", amountPaise: 800, paidAmountPaise: 200 },
  ]);
  assert.deepEqual(allocation, [
    { allocationId: "a", rewardId: "r1", amountPaise: 700 },
    { allocationId: "b", rewardId: "r2", amountPaise: 300 },
  ]);
});

test("Captain payment reversal is scoped to allocations from that original payment and supports partial reversal", () => {
  const reversed = planCaptainPaymentReversal(650, [
    { id: "p1-a", allocationId: "a", rewardId: "r1", amountPaise: 700 },
    { id: "p1-b", allocationId: "b", rewardId: "r2", amountPaise: 300 },
  ], [{ originalAllocationId: "p1-a", amountPaise: 200 }]);
  assert.deepEqual(reversed, [
    { paidAllocationId: "p1-a", allocationId: "a", rewardId: "r1", amountPaise: 500 },
    { paidAllocationId: "p1-b", allocationId: "b", rewardId: "r2", amountPaise: 150 },
  ]);
  assert.throws(() => planCaptainPaymentReversal(1001, [{ id: "p1-a", allocationId: "a", rewardId: "r1", amountPaise: 1000 }]), /exceeds/);
});


test("Restaurant approval is required before QR generation and pending reconciliation blocks approval", () => {
  assert.equal(canApproveWeeklyPayout({ status: "CALCULATED", payoutAmountPaise: 1000, outstandingPaise: 1000 }), true);
  assert.equal(canApproveWeeklyPayout({ status: "PAYMENT_PENDING", payoutAmountPaise: 1000, outstandingPaise: 1000 }), true); // legacy calculated records
  assert.equal(canApproveWeeklyPayout({ status: "CALCULATED", payoutAmountPaise: 1000, outstandingPaise: 1000, pendingReconciliationCount: 1 }), false);
  assert.equal(canApproveWeeklyPayout({ status: "PAID", payoutAmountPaise: 1000, outstandingPaise: 0 }), false);
  assert.equal(canApproveWeeklyPayout({ status: "CALCULATED", payoutAmountPaise: 0, outstandingPaise: 0 }), false);
});

test("closing or expiring a QR returns payout to its correct approved/calculated balance state", () => {
  assert.equal(getWeeklyPayoutStatusAfterQrClose({ paidAmountPaise: 0, approvedAt: null, approvedBy: null }), "CALCULATED");
  assert.equal(getWeeklyPayoutStatusAfterQrClose({ paidAmountPaise: 0, approvedAt: new Date(), approvedBy: "admin" }), "APPROVED");
  assert.equal(getWeeklyPayoutStatusAfterQrClose({ payoutAmountPaise: 1000, paidAmountPaise: 100, approvedAt: new Date(), approvedBy: "admin" }), "PARTIALLY_PAID");
  assert.equal(getWeeklyPayoutStatusAfterQrClose({ payoutAmountPaise: 1000, paidAmountPaise: 1000, approvedAt: new Date(), approvedBy: "admin" }), "PAID");
});

test("manual payment can use only the current active, unexpired QR reference", () => {
  const now = new Date("2026-12-30T00:00:00Z");
  const active = { reference: "BLWABC12345", status: "ACTIVE", expiresAt: new Date("2026-12-30T00:15:00Z") };
  assert.equal(isWeeklyPayoutQrUsable(active, now), true);
  assert.equal(isWeeklyPayoutQrUsable(active, now, "BLWABC12345"), true);
  assert.equal(isWeeklyPayoutQrUsable(active, now, "BLWOLD12345"), false);
  assert.equal(isWeeklyPayoutQrUsable({ ...active, status: "SUPERSEDED" }, now), false);
  assert.equal(isWeeklyPayoutQrUsable({ ...active, expiresAt: now }, now), false);
});

test("two partial payments retain separate allocation ownership for reversals", () => {
  const firstPayment = planCaptainPaymentAllocations(1000, [
    { id: "a", rewardId: "r1", amountPaise: 1000, paidAmountPaise: 0 },
    { id: "b", rewardId: "r2", amountPaise: 1000, paidAmountPaise: 0 },
  ]);
  const secondPayment = planCaptainPaymentAllocations(1000, [
    { id: "a", rewardId: "r1", amountPaise: 1000, paidAmountPaise: 1000 },
    { id: "b", rewardId: "r2", amountPaise: 1000, paidAmountPaise: 0 },
  ]);
  assert.deepEqual(firstPayment, [{ allocationId: "a", rewardId: "r1", amountPaise: 1000 }]);
  assert.deepEqual(secondPayment, [{ allocationId: "b", rewardId: "r2", amountPaise: 1000 }]);
  assert.deepEqual(planCaptainPaymentReversal(1000, [{ id: "p2-b", allocationId: "b", rewardId: "r2", amountPaise: 1000 }]), [
    { paidAllocationId: "p2-b", allocationId: "b", rewardId: "r2", amountPaise: 1000 },
  ]);
});


test("late Restaurant refund debits preserve paid amounts and carry excess debt forward", () => {
  assert.deepEqual(applyLateRefundToRestaurantPayout(10000, 6000, 2000, 3000), {
    payoutAmountPaise: 7000, outstandingPaise: 1000, carryForwardDebitPaise: 2000, carryForwardDeltaPaise: 0,
  });
  assert.deepEqual(applyLateRefundToRestaurantPayout(10000, 6000, 2000, 15000), {
    payoutAmountPaise: 6000, outstandingPaise: 0, carryForwardDebitPaise: 13000, carryForwardDeltaPaise: 11000,
  });
  assert.throws(() => applyLateRefundToRestaurantPayout(1000, 1200, 0, 100), /payments cannot exceed/);
});


test("successful manual payout requires the exact active QR reference and beneficiary snapshot", () => {
  const input = {
    requestedReference: "BLWABC1234567890",
    payoutId: "payout-1",
    qrPayoutId: "payout-1",
    qr: { reference: "BLWABC1234567890", status: "ACTIVE", expiresAt: "2026-12-30T12:00:00.000Z", amountPaise: 200000, upiIdSnapshot: "owner@okaxis", beneficiaryNameSnapshot: "Restaurant One" },
    now: new Date("2026-12-30T11:00:00.000Z"),
    paymentAmountPaise: 200000,
    outstandingPaise: 200000,
    expectedUpiId: "owner@okaxis",
    expectedBeneficiaryName: "Restaurant One",
  };
  assert.equal(validateWeeklyPayoutQrPayment(input), null);
});

test("manual payout QR validation rejects missing, malformed and unknown references", () => {
  const common = { payoutId: "p1", qrPayoutId: "p1", qr: null, paymentAmountPaise: 1000, outstandingPaise: 1000, expectedUpiId: "owner@okaxis", expectedBeneficiaryName: "Owner" };
  assert.equal(validateWeeklyPayoutQrPayment({ ...common, requestedReference: undefined }), "PAYOUT_QR_REFERENCE_REQUIRED");
  assert.equal(validateWeeklyPayoutQrPayment({ ...common, requestedReference: "   " }), "PAYOUT_QR_REFERENCE_REQUIRED");
  assert.equal(validateWeeklyPayoutQrPayment({ ...common, requestedReference: "BLWBAD" }), "PAYOUT_QR_REFERENCE_INVALID");
  assert.equal(validateWeeklyPayoutQrPayment({ ...common, requestedReference: "BLWABC1234567890" }), "PAYOUT_QR_REFERENCE_UNKNOWN");
});

test("manual payout QR validation rejects QR references belonging to another payout", () => {
  const result = validateWeeklyPayoutQrPayment({
    requestedReference: "BLWABC1234567890", payoutId: "payout-2", qrPayoutId: "payout-1",
    qr: { reference: "BLWABC1234567890", status: "ACTIVE", expiresAt: "2026-12-30T12:00:00Z", amountPaise: 1000, upiIdSnapshot: "owner@okaxis", beneficiaryNameSnapshot: "Owner" },
    now: new Date("2026-12-30T11:00:00Z"), paymentAmountPaise: 1000, outstandingPaise: 1000,
    expectedUpiId: "owner@okaxis", expectedBeneficiaryName: "Owner",
  });
  assert.equal(result, "PAYOUT_QR_PAYOUT_MISMATCH");
});

test("manual payout QR validation rejects a different beneficiary snapshot", () => {
  const result = validateWeeklyPayoutQrPayment({
    requestedReference: "BLWABC1234567890", payoutId: "payout-1", qrPayoutId: "payout-1",
    qr: { reference: "BLWABC1234567890", status: "ACTIVE", expiresAt: "2026-12-30T12:00:00Z", amountPaise: 1000, upiIdSnapshot: "other@okaxis", beneficiaryNameSnapshot: "Other" },
    now: new Date("2026-12-30T11:00:00Z"), paymentAmountPaise: 1000, outstandingPaise: 1000,
    expectedUpiId: "owner@okaxis", expectedBeneficiaryName: "Owner",
  });
  assert.equal(result, "PAYOUT_QR_BENEFICIARY_MISMATCH");
});

test("manual payout QR validation rejects expired, cancelled and superseded QR records", () => {
  const base = { reference: "BLWABC1234567890", amountPaise: 1000, upiIdSnapshot: "owner@okaxis", beneficiaryNameSnapshot: "Owner" };
  const common = { requestedReference: base.reference, payoutId: "p1", qrPayoutId: "p1", now: new Date("2026-12-30T11:00:00Z"), paymentAmountPaise: 1000, outstandingPaise: 1000, expectedUpiId: "owner@okaxis", expectedBeneficiaryName: "Owner" };
  assert.equal(validateWeeklyPayoutQrPayment({ ...common, qr: { ...base, status: "ACTIVE", expiresAt: "2026-12-30T10:59:59Z" } }), "PAYOUT_QR_EXPIRED");
  assert.equal(validateWeeklyPayoutQrPayment({ ...common, qr: { ...base, status: "EXPIRED", expiresAt: "2026-12-30T12:00:00Z" } }), "PAYOUT_QR_EXPIRED");
  assert.equal(validateWeeklyPayoutQrPayment({ ...common, qr: { ...base, status: "CANCELLED", expiresAt: "2026-12-30T12:00:00Z" } }), "PAYOUT_QR_CANCELLED");
  assert.equal(validateWeeklyPayoutQrPayment({ ...common, qr: { ...base, status: "SUPERSEDED", expiresAt: "2026-12-30T12:00:00Z" } }), "PAYOUT_QR_SUPERSEDED");
});

test("manual payout QR validation rejects already-used QR references", () => {
  const result = validateWeeklyPayoutQrPayment({
    requestedReference: "BLWABC1234567890", payoutId: "p1", qrPayoutId: "p1", alreadyUsed: true,
    qr: { reference: "BLWABC1234567890", status: "ACTIVE", expiresAt: "2026-12-30T12:00:00Z", amountPaise: 1000, upiIdSnapshot: "owner@okaxis", beneficiaryNameSnapshot: "Owner" },
    now: new Date("2026-12-30T11:00:00Z"), paymentAmountPaise: 1000, outstandingPaise: 1000,
    expectedUpiId: "owner@okaxis", expectedBeneficiaryName: "Owner",
  });
  assert.equal(result, "PAYOUT_QR_ALREADY_USED");
});

test("partial payment accepts an amount below the active QR's full outstanding amount", () => {
  const result = validateWeeklyPayoutQrPayment({
    requestedReference: "BLWABC1234567890", payoutId: "p1", qrPayoutId: "p1",
    qr: { reference: "BLWABC1234567890", status: "ACTIVE", expiresAt: "2026-12-30T12:00:00Z", amountPaise: 200000, upiIdSnapshot: "owner@okaxis", beneficiaryNameSnapshot: "Owner" },
    now: new Date("2026-12-30T11:00:00Z"), paymentAmountPaise: 100000, outstandingPaise: 200000,
    expectedUpiId: "owner@okaxis", expectedBeneficiaryName: "Owner",
  });
  assert.equal(result, null);
  // A partial transfer changes outstanding to ₹1,000; the old ₹2,000 QR no longer matches.
  assert.equal(validateWeeklyPayoutQrPayment({
    requestedReference: "BLWABC1234567890", payoutId: "p1", qrPayoutId: "p1",
    qr: { reference: "BLWABC1234567890", status: "ACTIVE", expiresAt: "2026-12-30T12:00:00Z", amountPaise: 200000, upiIdSnapshot: "owner@okaxis", beneficiaryNameSnapshot: "Owner" },
    now: new Date("2026-12-30T11:00:00Z"), paymentAmountPaise: 100000, outstandingPaise: 100000,
    expectedUpiId: "owner@okaxis", expectedBeneficiaryName: "Owner",
  }), "PAYOUT_QR_AMOUNT_MISMATCH");
  // Regenerated QR for the new outstanding ₹1,000 is accepted.
  assert.equal(validateWeeklyPayoutQrPayment({
    requestedReference: "BLWDEF1234567890", payoutId: "p1", qrPayoutId: "p1",
    qr: { reference: "BLWDEF1234567890", status: "ACTIVE", expiresAt: "2026-12-30T12:00:00Z", amountPaise: 100000, upiIdSnapshot: "owner@okaxis", beneficiaryNameSnapshot: "Owner" },
    now: new Date("2026-12-30T11:00:00Z"), paymentAmountPaise: 100000, outstandingPaise: 100000,
    expectedUpiId: "owner@okaxis", expectedBeneficiaryName: "Owner",
  }), null);
});

test("manual payout QR validation rejects overpayment and mismatched QR outstanding amount", () => {
  const common = { requestedReference: "BLWABC1234567890", payoutId: "p1", qrPayoutId: "p1", now: new Date("2026-12-30T11:00:00Z"), outstandingPaise: 1000, expectedUpiId: "owner@okaxis", expectedBeneficiaryName: "Owner" };
  const qr = { reference: "BLWABC1234567890", status: "ACTIVE", expiresAt: "2026-12-30T12:00:00Z", amountPaise: 1000, upiIdSnapshot: "owner@okaxis", beneficiaryNameSnapshot: "Owner" };
  assert.equal(validateWeeklyPayoutQrPayment({ ...common, qr, paymentAmountPaise: 1001 }), "PAYOUT_AMOUNT_EXCEEDS_OUTSTANDING");
  assert.equal(validateWeeklyPayoutQrPayment({ ...common, qr: { ...qr, amountPaise: 900 }, paymentAmountPaise: 900 }), "PAYOUT_QR_AMOUNT_MISMATCH");
});

test("QR validation is pure: rejected attempts cannot mutate payout balances or QR snapshots", () => {
  const payout = { outstandingPaise: 100000, paidAmountPaise: 100000, status: "PARTIALLY_PAID" };
  const qr = { reference: "BLWABC1234567890", status: "SUPERSEDED", expiresAt: "2026-12-30T12:00:00Z", amountPaise: 200000, upiIdSnapshot: "owner@okaxis", beneficiaryNameSnapshot: "Owner" };
  const payoutBefore = structuredClone(payout); const qrBefore = structuredClone(qr);
  const result = validateWeeklyPayoutQrPayment({ requestedReference: qr.reference, payoutId: "p1", qrPayoutId: "p1", qr, now: new Date("2026-12-30T11:00:00Z"), paymentAmountPaise: 50000, outstandingPaise: payout.outstandingPaise, expectedUpiId: "owner@okaxis", expectedBeneficiaryName: "Owner" });
  assert.equal(result, "PAYOUT_QR_SUPERSEDED");
  assert.deepEqual(payout, payoutBefore);
  assert.deepEqual(qr, qrBefore);
});
