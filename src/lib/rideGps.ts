import { HttpError } from "./errors.js";
import { haversineKm } from "./distance.js";

export function calculateValidatedGpsSegment(input: {
  previous: { latitude: number; longitude: number };
  current: { latitude: number; longitude: number };
  previousServerReceivedAt: Date;
  serverReceivedAt: Date;
  previousAccuracyM: number;
  currentAccuracyM: number;
  maximumGapSeconds?: number;
  maximumSpeedMps?: number;
}): { segmentMeters: number; gapDetected: boolean; elapsedSeconds: number; rawSegmentMeters: number } {
  const elapsedSeconds = (input.serverReceivedAt.getTime() - input.previousServerReceivedAt.getTime()) / 1000;
  if (!Number.isFinite(elapsedSeconds) || elapsedSeconds <= 0) {
    throw new HttpError(409, "GPS sample receive time is not increasing", "OUT_OF_ORDER_GPS_SAMPLE");
  }
  const rawSegmentMeters = haversineKm(input.previous, input.current) * 1000;
  const maximumGapSeconds = input.maximumGapSeconds ?? 120;
  const maximumSpeedMps = input.maximumSpeedMps ?? 55;
  if (elapsedSeconds > maximumGapSeconds) {
    return { segmentMeters: 0, gapDetected: true, elapsedSeconds, rawSegmentMeters };
  }
  const speedMps = rawSegmentMeters / elapsedSeconds;
  if (speedMps > maximumSpeedMps) {
    throw new HttpError(422, "GPS movement exceeds the allowed speed sanity limit", "GPS_SPEED_JUMP_REJECTED", { speedMps: Number(speedMps.toFixed(2)) });
  }
  const accuracyNoise = (Math.max(0, input.previousAccuracyM) + Math.max(0, input.currentAccuracyM)) / 2;
  return { segmentMeters: Math.max(0, rawSegmentMeters - accuracyNoise), gapDetected: false, elapsedSeconds, rawSegmentMeters };
}
