import test from "node:test";
import assert from "node:assert/strict";
import { deriveRangeUnlockPayoutState } from "../lib/rangeUnlockPayoutPolicy.js";

test("unpaid immutable earning remains outstanding", () => {
  assert.deepEqual(deriveRangeUnlockPayoutState(1500, []), { status: "OUTSTANDING", paidPaise: 0, outstandingPaise: 1500 });
});

test("full externally confirmed payout marks earning paid exactly once", () => {
  assert.deepEqual(deriveRangeUnlockPayoutState(1500, [{ amountPaise: 1500 }]), { status: "PAID", paidPaise: 1500, outstandingPaise: 0 });
});

test("partial payout is not accepted unless the existing payout mechanism supports it", () => {
  assert.throws(() => deriveRangeUnlockPayoutState(1500, [{ amountPaise: 500 }]));
});

test("duplicate payout rows cannot mark one earning as paid twice", () => {
  assert.throws(() => deriveRangeUnlockPayoutState(1500, [{ amountPaise: 1500 }, { amountPaise: 1500 }]));
});

test("unsafe or invalid paise values are rejected", () => {
  assert.throws(() => deriveRangeUnlockPayoutState(1500.1, []));
  assert.throws(() => deriveRangeUnlockPayoutState(0, []));
});
