import { AuditLog, Captain, CaptainDispatchEvent, CaptainDispatchOffer } from "../models/index.js";
import { HttpError } from "../lib/errors.js";
import { inTransaction } from "../lib/transaction.js";
import { isCaptainVehicleType } from "./captain-vehicle-direction-policy.js";

export async function updateCaptainVehicleType(captainId: string, vehicleType: unknown) {
  if (!isCaptainVehicleType(vehicleType)) throw new HttpError(400, "Select either Bike or Scooty", "CAPTAIN_VEHICLE_TYPE_INVALID");
  const result = await inTransaction(async (session) => {
    const now = new Date();
    const captain = await Captain.findById(captainId).session(session);
    if (!captain) throw new HttpError(404, "Captain profile was not found", "CAPTAIN_NOT_FOUND");
    if (captain.isAvailable) throw new HttpError(409, "Go offline before changing your vehicle type", "CAPTAIN_VEHICLE_PROFILE_BUSY");
    if (captain.activeJobId) throw new HttpError(409, "Vehicle type cannot change while an active job is assigned", "CAPTAIN_VEHICLE_PROFILE_BUSY");
    const reservation = (captain as any).dispatchReservation;
    if (reservation?.offerId) {
      const expiresAt = reservation.expiresAt ? new Date(reservation.expiresAt) : null;
      if (!expiresAt || expiresAt.getTime() > now.getTime()) {
        throw new HttpError(409, "An active dispatch offer must finish before changing vehicle type", "CAPTAIN_VEHICLE_PROFILE_BUSY");
      }
      // Reconcile only this Captain's exact expired offer generation before releasing its reservation.
      const expired = await CaptainDispatchOffer.findOneAndUpdate({
        offerId: reservation.offerId, captainId, status: { $in: ["OFFERED", "VIEWED"] }, expiresAt: { $lte: now },
      }, { $set: { status: "EXPIRED" } }, { new: true, session });
      await Captain.updateOne({ _id: captainId, "dispatchReservation.offerId": reservation.offerId, activeJobId: null }, { $unset: { dispatchReservation: "" } }, { session });
      if (expired) {
        await CaptainDispatchEvent.updateOne({ eventId: `${reservation.offerId}:expired-unviewed` }, { $setOnInsert: {
          eventId: `${reservation.offerId}:expired-unviewed`, eventType: "OFFER_EXPIRED_UNVIEWED", offerId: reservation.offerId,
          jobId: expired.jobId, jobType: expired.jobType, captainId, actor: "SYSTEM",
        } }, { upsert: true, session });
      }
    }
    const previousVehicleType = (captain as any).vehicleType ?? null;
    captain.set({ vehicleType, vehicleTypeUpdatedAt: now, vehicleTypeSource: "CAPTAIN_DECLARED" });
    await captain.save({ session });
    await AuditLog.create([{
      actorId: captainId, actorRole: "CAPTAIN", action: "CAPTAIN_VEHICLE_TYPE_UPDATED",
      entityType: "CAPTAIN", entityId: captain._id,
      metadata: { previousVehicleType, vehicleType, source: "CAPTAIN_DECLARED" },
    }], { session });
    return { vehicleType: captain.vehicleType, vehicleTypeUpdatedAt: captain.vehicleTypeUpdatedAt, source: "CAPTAIN_DECLARED" as const };
  });
  return { ...result, canEdit: true };
}
