export type CustomerCaptainLocationSnapshot = {
  coordinates?: unknown;
  locationUpdatedAt?: Date | string | number | null;
};

export type CustomerCaptainLocationStatus = "AVAILABLE" | "TEMPORARILY_UNAVAILABLE";

/** Customer tracking receives only a freshness status, never raw Captain GPS coordinates. */
export function getCustomerCaptainLocationStatus(
  snapshot: CustomerCaptainLocationSnapshot | null | undefined,
  nowMs = Date.now(),
  maxAgeMs = 120_000,
): CustomerCaptainLocationStatus {
  if (!snapshot || !Array.isArray(snapshot.coordinates) || snapshot.coordinates.length !== 2) {
    return "TEMPORARILY_UNAVAILABLE";
  }
  const longitude = Number(snapshot.coordinates[0]);
  const latitude = Number(snapshot.coordinates[1]);
  if (!Number.isFinite(longitude) || longitude < -180 || longitude > 180 ||
      !Number.isFinite(latitude) || latitude < -90 || latitude > 90) {
    return "TEMPORARILY_UNAVAILABLE";
  }
  const value = snapshot.locationUpdatedAt;
  const updatedAt = value instanceof Date ? value.getTime() : value == null ? NaN : new Date(value).getTime();
  if (!Number.isFinite(updatedAt) || updatedAt > nowMs + 5_000 || nowMs - updatedAt > maxAgeMs) {
    return "TEMPORARILY_UNAVAILABLE";
  }
  return "AVAILABLE";
}

export function sanitizeCustomerCaptainProfile<T extends Record<string, unknown>>(captain: T): Omit<T, "location" | "locationUpdatedAt" | "headingDegrees" | "headingSpeedMps" | "headingAccuracyM" | "headingUpdatedAt"> {
  const safe = { ...captain };
  delete safe.location;
  delete safe.locationUpdatedAt;
  delete safe.headingDegrees;
  delete safe.headingSpeedMps;
  delete safe.headingAccuracyM;
  delete safe.headingUpdatedAt;
  return safe;
}
