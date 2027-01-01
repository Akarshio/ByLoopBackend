import test from "node:test";
import assert from "node:assert/strict";
import { calculateFoodEtaSeconds, FOOD_ETA_BUFFER_SECONDS, validateFoodPreparationMinutes, parseGoogleDurationSeconds } from "../lib/foodEtaPolicy.ts";

test("Restaurant preparation duration accepts only whole minutes from 1 through 240", () => {
  assert.equal(validateFoodPreparationMinutes(10), 10);
  assert.throws(() => validateFoodPreparationMinutes(0));
  assert.throws(() => validateFoodPreparationMinutes(1.5));
  assert.throws(() => validateFoodPreparationMinutes(241));
});

test("Google protobuf duration parses integer and fractional seconds", () => {
  assert.equal(parseGoogleDurationSeconds("123s"), 123);
  assert.equal(parseGoogleDurationSeconds("123.2s"), 124);
  assert.throws(() => parseGoogleDurationSeconds("1m"));
  assert.throws(() => parseGoogleDurationSeconds("0s"));
});

test("Food ETA adds the 180-second buffer exactly once", () => {
  assert.equal(calculateFoodEtaSeconds({ preparationMinutes: 15, routeDurationSeconds: 18 * 60 }), 36 * 60);
  assert.equal(FOOD_ETA_BUFFER_SECONDS, 180);
});

test("Food ETA decreases with server elapsed preparation and is zero-prep after ready", () => {
  assert.equal(calculateFoodEtaSeconds({ preparationMinutes: 15, elapsedPreparationSeconds: 300, routeDurationSeconds: 1080 }), 31 * 60);
  assert.equal(calculateFoodEtaSeconds({ preparationMinutes: 15, elapsedPreparationSeconds: 0, routeDurationSeconds: 1080, ready: true }), 21 * 60);
});
