export const RESTAURANT_WAITING_GRACE_SECONDS = 180;
export const RESTAURANT_WAITING_RATE_PAISE_PER_STARTED_MINUTE = 150;

export type RestaurantWaitingCharge = {
  elapsedSeconds: number;
  chargeableMinutes: number;
  waitingChargePaise: number;
};

export type RestaurantWaitingStopPatch = {
  waitingStoppedAt: Date;
  waitingElapsedSeconds: number;
  waitingChargeableMinutes: number;
  waitingChargePaise: number;
  waitingStatus: "STOPPED";
  waitingChargePostedAt: Date | null;
};

export type RestaurantWaitingCancelPatch = {
  waitingStoppedAt: Date | null;
  waitingElapsedSeconds: number;
  waitingChargeableMinutes: 0;
  waitingChargePaise: 0;
  waitingStatus: "CANCELLED";
  waitingChargePostedAt: null;
};

export function calculateRestaurantWaitingCharge(startedAt: Date | string | number, stoppedAt: Date | string | number): RestaurantWaitingCharge {
  const startMs = startedAt instanceof Date ? startedAt.getTime() : new Date(startedAt).getTime();
  const stopMs = stoppedAt instanceof Date ? stoppedAt.getTime() : new Date(stoppedAt).getTime();
  if (!Number.isFinite(startMs) || !Number.isFinite(stopMs) || stopMs < startMs) {
    throw new Error("Invalid restaurant waiting timestamps");
  }
  const elapsedMilliseconds = stopMs - startMs;
  const elapsedSeconds = Math.floor(elapsedMilliseconds / 1000);
  // Apply the rule to the full timestamp precision. Flooring to seconds before
  // calculating started minutes would incorrectly delay a new ₹1.50 charge
  // until the next whole second after a minute boundary.
  const graceMilliseconds = RESTAURANT_WAITING_GRACE_SECONDS * 1000;
  const chargeableMinutes = Math.max(0, Math.ceil((elapsedMilliseconds - graceMilliseconds) / 60_000));
  return { elapsedSeconds, chargeableMinutes, waitingChargePaise: chargeableMinutes * RESTAURANT_WAITING_RATE_PAISE_PER_STARTED_MINUTE };
}

export function getRestaurantWaitingChargeState(startedAt: Date | string | number | null | undefined, stoppedAt?: Date | string | number | null, now: Date = new Date()) {
  if (!startedAt) return { status: "NOT_STARTED" as const, waitingStartedAt: null, waitingStoppedAt: null, ...{ elapsedSeconds: 0, chargeableMinutes: 0, waitingChargePaise: 0 }, freeSecondsRemaining: RESTAURANT_WAITING_GRACE_SECONDS };
  if (stoppedAt) return { status: "STOPPED" as const, waitingStartedAt: new Date(startedAt), waitingStoppedAt: new Date(stoppedAt), ...calculateRestaurantWaitingCharge(startedAt, stoppedAt), freeSecondsRemaining: 0 };
  const current = calculateRestaurantWaitingCharge(startedAt, now);
  return { status: "ACTIVE" as const, waitingStartedAt: new Date(startedAt), waitingStoppedAt: null, ...current, freeSecondsRemaining: Math.max(0, RESTAURANT_WAITING_GRACE_SECONDS - current.elapsedSeconds) };
}


/** Build the authoritative persisted state when pickup is confirmed. */
export function buildRestaurantWaitingStopPatch(
  startedAt: Date | string | number,
  stoppedAt: Date | string | number,
): RestaurantWaitingStopPatch {
  const stopped = stoppedAt instanceof Date ? new Date(stoppedAt.getTime()) : new Date(stoppedAt);
  const charge = calculateRestaurantWaitingCharge(startedAt, stopped);
  return {
    waitingStoppedAt: stopped,
    waitingElapsedSeconds: charge.elapsedSeconds,
    waitingChargeableMinutes: charge.chargeableMinutes,
    waitingChargePaise: charge.waitingChargePaise,
    waitingStatus: "STOPPED",
    waitingChargePostedAt: charge.waitingChargePaise > 0 ? stopped : null,
  };
}

/** Cancellation preserves elapsed time but deliberately zeroes the payable amount. */
export function buildRestaurantWaitingCancelPatch(
  startedAt: Date | string | number | null | undefined,
  cancelledAt: Date | string | number,
): RestaurantWaitingCancelPatch {
  const cancelled = cancelledAt instanceof Date ? new Date(cancelledAt.getTime()) : new Date(cancelledAt);
  if (!Number.isFinite(cancelled.getTime())) throw new Error("Invalid restaurant waiting cancellation timestamp");
  let elapsedSeconds = 0;
  let waitingStoppedAt: Date | null = null;
  if (startedAt) {
    const start = startedAt instanceof Date ? new Date(startedAt.getTime()) : new Date(startedAt);
    if (!Number.isFinite(start.getTime()) || cancelled.getTime() < start.getTime()) {
      throw new Error("Invalid restaurant waiting cancellation timestamps");
    }
    elapsedSeconds = Math.floor((cancelled.getTime() - start.getTime()) / 1000);
    waitingStoppedAt = cancelled;
  }
  return {
    waitingStoppedAt,
    waitingElapsedSeconds: elapsedSeconds,
    waitingChargeableMinutes: 0,
    waitingChargePaise: 0,
    waitingStatus: "CANCELLED",
    waitingChargePostedAt: null,
  };
}

/** Stable pair of idempotency keys for the restaurant debit and Captain credit. */
export function restaurantWaitingChargeOperationKeys(deliveryJobId: string) {
  if (!deliveryJobId.trim()) throw new Error("Delivery job ID is required for waiting-charge posting");
  return {
    restaurantDebit: `restaurant-waiting-charge:${deliveryJobId}:debit`,
    captainCredit: `captain-waiting-charge:${deliveryJobId}:credit`,
  };
}
