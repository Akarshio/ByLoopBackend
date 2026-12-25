export type CompletionGpsSample = {
  clientSampleId: string;
  serverReceivedAt: Date;
  accuracyM: number;
};

export type CompletionGpsAssessment = {
  acknowledged: boolean;
  reason: "ACKNOWLEDGED" | "NO_FINAL_SAMPLE" | "FINAL_SAMPLE_NOT_LATEST" | "STALE_FINAL_SAMPLE" | "LOW_FINAL_SAMPLE_ACCURACY";
};

export function assessFinalGpsSample(input: {
  latestSample: CompletionGpsSample | null;
  latestFinalSample: CompletionGpsSample | null;
  now: Date;
  maxAgeSeconds: number;
  maxAccuracyMeters: number;
}): CompletionGpsAssessment {
  const { latestSample, latestFinalSample } = input;
  if (!latestFinalSample) return { acknowledged: false, reason: "NO_FINAL_SAMPLE" };
  if (!latestSample || latestFinalSample.clientSampleId !== latestSample.clientSampleId) {
    return { acknowledged: false, reason: "FINAL_SAMPLE_NOT_LATEST" };
  }
  const ageMs = input.now.getTime() - latestFinalSample.serverReceivedAt.getTime();
  if (!Number.isFinite(ageMs) || ageMs < 0 || ageMs > input.maxAgeSeconds * 1000) {
    return { acknowledged: false, reason: "STALE_FINAL_SAMPLE" };
  }
  if (!Number.isFinite(latestFinalSample.accuracyM) || latestFinalSample.accuracyM > input.maxAccuracyMeters) {
    return { acknowledged: false, reason: "LOW_FINAL_SAMPLE_ACCURACY" };
  }
  return { acknowledged: true, reason: "ACKNOWLEDGED" };
}


export function isSameGpsSamplePayload(existing: { clientTimestamp: Date; latitude: number; longitude: number; accuracyM: number }, incoming: { clientTimestamp: Date; latitude: number; longitude: number; accuracyM: number }): boolean {
  return existing.clientTimestamp.getTime() === incoming.clientTimestamp.getTime() &&
    existing.latitude === incoming.latitude &&
    existing.longitude === incoming.longitude &&
    existing.accuracyM === incoming.accuracyM;
}
