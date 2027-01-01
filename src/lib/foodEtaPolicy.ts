export const FOOD_ETA_BUFFER_SECONDS = 180;
export const MIN_FOOD_PREPARATION_MINUTES = 1;
export const MAX_FOOD_PREPARATION_MINUTES = 240;

export function validateFoodPreparationMinutes(value: unknown): number {
  if (!Number.isInteger(value) || Number(value) < MIN_FOOD_PREPARATION_MINUTES || Number(value) > MAX_FOOD_PREPARATION_MINUTES) {
    throw new Error(`Preparation time must be a whole number between ${MIN_FOOD_PREPARATION_MINUTES} and ${MAX_FOOD_PREPARATION_MINUTES} minutes`);
  }
  return Number(value);
}

export function calculateFoodEtaSeconds(input: { preparationMinutes: number; elapsedPreparationSeconds?: number; routeDurationSeconds: number; ready?: boolean }): number {
  const prep = validateFoodPreparationMinutes(input.preparationMinutes);
  if (!Number.isFinite(input.routeDurationSeconds) || input.routeDurationSeconds <= 0) throw new Error("A valid Google driving duration is required");
  const elapsed = Math.max(0, Math.floor(Number(input.elapsedPreparationSeconds ?? 0)));
  const remaining = input.ready ? 0 : Math.max(0, prep * 60 - elapsed);
  return remaining + Math.ceil(input.routeDurationSeconds) + FOOD_ETA_BUFFER_SECONDS;
}

export function parseGoogleDurationSeconds(value: unknown): number {
  if (typeof value !== "string" || !/^\d+(?:\.\d+)?s$/.test(value.trim())) throw new Error("Google Routes returned an invalid duration");
  const seconds = Number(value.trim().slice(0, -1));
  if (!Number.isFinite(seconds) || seconds <= 0 || seconds > 86400) throw new Error("Google Routes returned an invalid duration");
  return Math.ceil(seconds);
}
