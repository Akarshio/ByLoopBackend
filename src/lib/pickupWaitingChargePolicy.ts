export const PICKUP_WAITING_FREE_GRACE_MS = 180_000;
export const PICKUP_WAITING_RATE_PAISE_PER_STARTED_MINUTE = 150;

export function calculatePickupWaitingCharge(startedAt: Date | string, stoppedAt: Date | string) {
  const start = new Date(startedAt);
  const stop = new Date(stoppedAt);
  const elapsedMilliseconds = stop.getTime() - start.getTime();
  if (!Number.isFinite(start.getTime()) || !Number.isFinite(stop.getTime()) || elapsedMilliseconds < 0) {
    throw new Error("Pickup waiting timestamps are invalid or reversed");
  }
  const chargeableMinutes = Math.max(0, Math.ceil((elapsedMilliseconds - PICKUP_WAITING_FREE_GRACE_MS) / 60_000));
  return {
    elapsedMilliseconds,
    elapsedSeconds: Math.floor(elapsedMilliseconds / 1000),
    chargeableMinutes,
    waitingChargePaise: chargeableMinutes * PICKUP_WAITING_RATE_PAISE_PER_STARTED_MINUTE,
  };
}

export function getPickupWaitingState(startedAt: Date | string | null | undefined, stoppedAt: Date | string | null | undefined, now = new Date(), status = "NOT_STARTED") {
  if (status === "CANCELLED") return {
    status, waitingStartedAt: startedAt ?? null, waitingStoppedAt: stoppedAt ?? null,
    elapsedMilliseconds: 0, elapsedSeconds: 0, chargeableMinutes: 0, waitingChargePaise: 0, freeMillisecondsRemaining: 0,
  };
  if (!startedAt) return {
    status: "NOT_STARTED", waitingStartedAt: null, waitingStoppedAt: stoppedAt ?? null,
    elapsedMilliseconds: 0, elapsedSeconds: 0, chargeableMinutes: 0, waitingChargePaise: 0, freeMillisecondsRemaining: PICKUP_WAITING_FREE_GRACE_MS,
  };
  const end = stoppedAt ? new Date(stoppedAt) : now;
  const calculated = calculatePickupWaitingCharge(startedAt, end);
  return {
    status: stoppedAt ? "STOPPED" : "ACTIVE", waitingStartedAt: startedAt, waitingStoppedAt: stoppedAt ?? null,
    ...calculated,
    freeMillisecondsRemaining: Math.max(0, PICKUP_WAITING_FREE_GRACE_MS - calculated.elapsedMilliseconds),
  };
}

export type PickupWaitingCancelPatch = {
  pickupWaitingStatus: "CANCELLED";
  pickupWaitingStartedAt?: Date | string;
  pickupWaitingStoppedAt: Date | null;
  pickupWaitingElapsedSeconds: number;
  pickupWaitingChargeableMinutes: 0;
  pickupWaitingChargePaise: 0;
  pickupWaitingChargePostedAt: null;
};

export function buildPickupWaitingCancelPatch(startedAt: Date | string | null | undefined, stoppedAt = new Date()): PickupWaitingCancelPatch {
  if (!startedAt) return {
    pickupWaitingStatus: "CANCELLED", pickupWaitingStoppedAt: null, pickupWaitingElapsedSeconds: 0,
    pickupWaitingChargeableMinutes: 0, pickupWaitingChargePaise: 0, pickupWaitingChargePostedAt: null,
  };
  const start = new Date(startedAt);
  const end = new Date(stoppedAt);
  if (!Number.isFinite(start.getTime()) || !Number.isFinite(end.getTime()) || end.getTime() < start.getTime()) {
    throw new Error("Pickup waiting cancellation timestamps are invalid or reversed");
  }
  return {
    pickupWaitingStatus: "CANCELLED", pickupWaitingStoppedAt: end,
    pickupWaitingElapsedSeconds: Math.floor((end.getTime() - start.getTime()) / 1000),
    pickupWaitingChargeableMinutes: 0, pickupWaitingChargePaise: 0, pickupWaitingChargePostedAt: null,
  };
}
