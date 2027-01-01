import test from "node:test";
import assert from "node:assert/strict";

process.env.OTP_PEPPER = process.env.OTP_PEPPER || "test-arrival-pin-pepper-for-local-tests-only";
const { secureCode, hashOtp, safeEqualHex, encryptSensitive, decryptSensitive } = await import("../lib/crypto.js");

test("arrival-stage verification PINs are exactly four numeric digits", () => {
  for (let i = 0; i < 250; i += 1) assert.match(secureCode(), /^\d{4}$/);
});
test("PIN hashes are scoped to the identity and verification stage", () => {
  const pin = "0427";
  const foodArrival = hashOtp("customer-1", "FOOD_CUSTOMER_ARRIVAL", pin);
  const foodCompletion = hashOtp("customer-1", "FOOD_PICKUP", pin);
  const rideArrival = hashOtp("customer-1", "RIDE_PICKUP_ARRIVAL", pin);
  assert.equal(safeEqualHex(foodArrival, hashOtp("customer-1", "FOOD_CUSTOMER_ARRIVAL", pin)), true);
  assert.equal(safeEqualHex(foodArrival, foodCompletion), false);
  assert.equal(safeEqualHex(foodArrival, rideArrival), false);
  assert.equal(safeEqualHex(foodArrival, hashOtp("customer-2", "FOOD_CUSTOMER_ARRIVAL", pin)), false);
});
test("PIN encryption is authenticated and reversible only with the configured key", () => {
  const encrypted = encryptSensitive("0427");
  assert.notEqual(encrypted, "0427");
  assert.equal(decryptSensitive(encrypted), "0427");
  assert.throws(() => decryptSensitive(`${encrypted.slice(0, -2)}xx`));
});
