export type CaptainVehicleType = "BIKE" | "SCOOTY";
export type CaptainServiceType = "FOOD_DELIVERY" | "BIKE_RIDE";
export type VehicleCompatibilityMode = "off" | "shadow" | "active";
export type VehicleCompatibilityPolicy = {
  mode: VehicleCompatibilityMode;
  allowedByService: Record<CaptainServiceType, readonly CaptainVehicleType[]>;
};

export const DEFAULT_VEHICLE_COMPATIBILITY_POLICY = {
  mode: "shadow",
  allowedByService: {
    FOOD_DELIVERY: ["BIKE", "SCOOTY"],
    BIKE_RIDE: ["BIKE", "SCOOTY"],
  },
} as const satisfies Readonly<VehicleCompatibilityPolicy>;

export function isCaptainVehicleType(value: unknown): value is CaptainVehicleType {
  return value === "BIKE" || value === "SCOOTY";
}

export function isCaptainVehicleCompatible(
  jobType: CaptainServiceType,
  vehicleType: unknown,
  policy: VehicleCompatibilityPolicy = DEFAULT_VEHICLE_COMPATIBILITY_POLICY,
): boolean {
  if (policy.mode === "off") return true;
  if (!isCaptainVehicleType(vehicleType)) return policy.mode !== "active";
  return policy.allowedByService[jobType].includes(vehicleType);
}

export function shouldCaptainBeCountedAsVehicleUnknown(vehicleType: unknown): boolean {
  return !isCaptainVehicleType(vehicleType);
}

export type CaptainDirectionPolicy = {
  enabled: boolean;
  minimumSpeedMps: number;
  maximumAccuracyM: number;
  freshnessSeconds: number;
  maximumBonusSeconds: number;
};

export const DEFAULT_CAPTAIN_DIRECTION_POLICY: Readonly<CaptainDirectionPolicy> = Object.freeze({
  enabled: true,
  minimumSpeedMps: 2,
  maximumAccuracyM: 35,
  freshnessSeconds: 30,
  maximumBonusSeconds: 3,
});

export type CaptainDirectionPolicyOverrides = Partial<CaptainDirectionPolicy>;

export type HeadingCandidate = {
  headingDegrees?: unknown;
  headingSpeedMps?: unknown;
  headingAccuracyM?: unknown;
  headingUpdatedAt?: Date | string | null;
  locationUpdatedAt?: Date | string | null;
  status?: string;
  isAvailable?: boolean;
  activeJobId?: unknown;
};

function timestamp(value: Date | string | null | undefined): number {
  if (!value) return Number.NaN;
  const parsed = value instanceof Date ? value.getTime() : new Date(value).getTime();
  return Number.isFinite(parsed) ? parsed : Number.NaN;
}

export function getUsableCaptainHeading(
  candidate: HeadingCandidate,
  now = new Date(),
  policy: CaptainDirectionPolicyOverrides = {},
): number | null {
  const config = { ...DEFAULT_CAPTAIN_DIRECTION_POLICY, ...policy };
  if (!config.enabled || candidate.status !== "ACTIVE" || candidate.isAvailable !== true || candidate.activeJobId) return null;
  if (typeof candidate.headingDegrees !== "number" || typeof candidate.headingSpeedMps !== "number" || typeof candidate.headingAccuracyM !== "number") return null;
  const heading = candidate.headingDegrees;
  const speed = candidate.headingSpeedMps;
  const accuracy = candidate.headingAccuracyM;
  if (!Number.isFinite(heading) || heading < 0 || heading >= 360) return null;
  if (!Number.isFinite(speed) || speed < config.minimumSpeedMps) return null;
  if (!Number.isFinite(accuracy) || accuracy < 0 || accuracy > config.maximumAccuracyM) return null;
  const headingAt = timestamp(candidate.headingUpdatedAt);
  const locationAt = timestamp(candidate.locationUpdatedAt);
  const ageMs = now.getTime() - headingAt;
  const locationAgeMs = now.getTime() - locationAt;
  if (!Number.isFinite(ageMs) || ageMs < 0 || ageMs > config.freshnessSeconds * 1000) return null;
  if (!Number.isFinite(locationAgeMs) || locationAgeMs < 0 || locationAgeMs > config.freshnessSeconds * 1000) return null;
  return heading;
}

export function smallestAngularDifferenceDegrees(a: number, b: number): number {
  if (!Number.isFinite(a) || !Number.isFinite(b)) return Number.NaN;
  const difference = Math.abs((((a - b) % 360) + 360) % 360);
  return Math.min(difference, 360 - difference);
}

/** Linear, non-penalizing preference: 0° receives at most cap; 180° receives zero. */
export function calculateDirectionBonusSeconds(
  headingDegrees: number | null,
  routeInitialBearingDegrees: number | null,
  maximumBonusSeconds = 3,
): number {
  if (headingDegrees == null || routeInitialBearingDegrees == null || !Number.isFinite(headingDegrees) || !Number.isFinite(routeInitialBearingDegrees)) return 0;
  const cap = Math.min(3, Math.max(0, Number.isFinite(maximumBonusSeconds) ? maximumBonusSeconds : 0));
  const difference = smallestAngularDifferenceDegrees(headingDegrees, routeInitialBearingDegrees);
  if (!Number.isFinite(difference)) return 0;
  return Number((cap * (1 - difference / 180)).toFixed(6));
}

export type DispatchHeadingMetadataInput = { headingDegrees?: unknown; speedMps?: unknown; accuracyM?: unknown };
export type SanitizedDispatchHeadingMetadata = { headingDegrees: number; headingSpeedMps: number; headingAccuracyM: number } | null;

/** Validate optional motion data without turning a bad optional field into a failed location update. */
export function sanitizeDispatchHeadingMetadata(
  input: DispatchHeadingMetadataInput,
  policy: CaptainDirectionPolicyOverrides = {},
): SanitizedDispatchHeadingMetadata {
  const config = { ...DEFAULT_CAPTAIN_DIRECTION_POLICY, ...policy };
  if (typeof input.headingDegrees !== "number" || typeof input.speedMps !== "number" || typeof input.accuracyM !== "number") return null;
  const headingDegrees = input.headingDegrees;
  const speedMps = input.speedMps;
  const accuracyM = input.accuracyM;
  if (!Number.isFinite(headingDegrees) || headingDegrees < 0 || headingDegrees >= 360) return null;
  if (!Number.isFinite(speedMps) || speedMps < config.minimumSpeedMps || speedMps > 55) return null;
  if (!Number.isFinite(accuracyM) || accuracyM < 0 || accuracyM > config.maximumAccuracyM) return null;
  return { headingDegrees, headingSpeedMps: speedMps, headingAccuracyM: accuracyM };
}

export type LatLngPoint = { latitude: number; longitude: number };

/** Google Encoded Polyline Algorithm Format decoder. Throws for malformed input. */
export function decodeGoogleEncodedPolyline(encoded: string): LatLngPoint[] {
  if (typeof encoded !== "string" || encoded.length < 2 || encoded.length > 100_000) throw new Error("Invalid encoded polyline");
  const points: LatLngPoint[] = [];
  let index = 0;
  let latitude = 0;
  let longitude = 0;
  const readDelta = () => {
    let result = 0;
    let shift = 0;
    let byte: number;
    do {
      if (index >= encoded.length || shift > 30) throw new Error("Malformed encoded polyline");
      byte = encoded.charCodeAt(index++) - 63;
      if (byte < 0 || byte > 63) throw new Error("Malformed encoded polyline");
      result |= (byte & 0x1f) << shift;
      shift += 5;
    } while (byte >= 0x20);
    return (result & 1) ? ~(result >> 1) : (result >> 1);
  };
  while (index < encoded.length) {
    latitude += readDelta();
    longitude += readDelta();
    const point = { latitude: latitude / 1e5, longitude: longitude / 1e5 };
    if (point.latitude < -90 || point.latitude > 90 || point.longitude < -180 || point.longitude > 180) throw new Error("Encoded polyline coordinate is out of range");
    points.push(point);
    if (points.length > 10_000) throw new Error("Encoded polyline contains too many points");
  }
  if (points.length < 2) throw new Error("Encoded polyline requires at least two points");
  return points;
}

function initialSegmentBearing(from: LatLngPoint, to: LatLngPoint): number | null {
  const toRad = (degrees: number) => degrees * Math.PI / 180;
  const lat1 = toRad(from.latitude);
  const lat2 = toRad(to.latitude);
  const deltaLon = toRad(to.longitude - from.longitude);
  const y = Math.sin(deltaLon) * Math.cos(lat2);
  const x = Math.cos(lat1) * Math.sin(lat2) - Math.sin(lat1) * Math.cos(lat2) * Math.cos(deltaLon);
  if (Math.abs(x) + Math.abs(y) < 1e-12) return null;
  return (Math.atan2(y, x) * 180 / Math.PI + 360) % 360;
}

/** Skips repeated/near-identical points and returns the first meaningful route segment bearing. */
export function initialBearingFromEncodedPolyline(encoded: string, minimumSegmentMeters = 1): number | null {
  const points = decodeGoogleEncodedPolyline(encoded);
  const first = points[0];
  if (!first) return null;
  for (let index = 1; index < points.length; index += 1) {
    const next = points[index];
    if (!next) continue;
    const lat1 = first.latitude * Math.PI / 180;
    const lat2 = next.latitude * Math.PI / 180;
    const deltaLat = lat2 - lat1;
    const deltaLon = (next.longitude - first.longitude) * Math.PI / 180;
    const a = Math.sin(deltaLat / 2) ** 2 + Math.cos(lat1) * Math.cos(lat2) * Math.sin(deltaLon / 2) ** 2;
    const distanceMeters = 6_371_000 * 2 * Math.atan2(Math.sqrt(a), Math.sqrt(Math.max(0, 1 - a)));
    if (distanceMeters < minimumSegmentMeters) continue;
    return initialSegmentBearing(first, next);
  }
  return null;
}

export function calculateCaptainEdgeDirectionBonus(
  candidate: HeadingCandidate,
  routeInitialBearingDegrees: number | null,
  now = new Date(),
  policy: CaptainDirectionPolicyOverrides = {},
): number {
  const config = { ...DEFAULT_CAPTAIN_DIRECTION_POLICY, ...policy };
  const heading = getUsableCaptainHeading(candidate, now, config);
  return calculateDirectionBonusSeconds(heading, routeInitialBearingDegrees, config.maximumBonusSeconds);
}
