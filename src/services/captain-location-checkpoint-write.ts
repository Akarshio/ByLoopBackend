export type CaptainCheckpointMongoModel = {
  updateOne: (filter: Record<string, unknown>, update: Record<string, unknown>) => Promise<{ matchedCount?: number; modifiedCount?: number }>;
};

export type CaptainCheckpointWriteInput = {
  captainId: string;
  receivedAt: Date;
  longitude: number;
  latitude: number;
  directionMetadata: {
    headingDegrees: number | null;
    headingSpeedMps: number | null;
    headingAccuracyM: number | null;
    headingUpdatedAt: number | null;
  };
  fixTimestampMs: number | null;
  dispatchEligibilityVersion?: number | null;
};

/**
 * Build and execute the exact atomic MongoDB checkpoint update used by the
 * Captain location service. Server receive time is always monotonic; when a
 * device fix timestamp is present it is an additional compare-and-set guard.
 */
export async function persistCaptainLocationCheckpoint(
  model: CaptainCheckpointMongoModel,
  input: CaptainCheckpointWriteInput,
) {
  const serverReceiveCondition = {
    $or: [
      { locationUpdatedAt: { $exists: false } },
      { locationUpdatedAt: null },
      { locationUpdatedAt: { $lte: input.receivedAt } },
    ],
  };
  const conditions: Record<string, unknown>[] = [serverReceiveCondition];
  if (input.fixTimestampMs !== null) {
    conditions.push({
      $or: [
        { locationFixTimestampMs: { $exists: false } },
        { locationFixTimestampMs: null },
        { locationFixTimestampMs: { $lt: input.fixTimestampMs } },
      ],
    });
  }

  const $set: Record<string, unknown> = {
    location: { type: "Point", coordinates: [input.longitude, input.latitude] },
    locationUpdatedAt: input.receivedAt,
    ...input.directionMetadata,
  };
  // Legacy callers without fixTimestampMs must not erase a previously valid
  // device-fix ordering marker. The server receive timestamp still advances.
  if (input.fixTimestampMs !== null) $set.locationFixTimestampMs = input.fixTimestampMs;

  const filter: Record<string, unknown> = { _id: input.captainId, status: "ACTIVE", $and: conditions };
  if (Number.isInteger(input.dispatchEligibilityVersion) && Number(input.dispatchEligibilityVersion) >= 0) {
    filter.dispatchEligibilityVersion = Number(input.dispatchEligibilityVersion);
  }
  return model.updateOne(
    filter,
    { $set },
  );
}
