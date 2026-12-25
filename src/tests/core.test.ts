import test from "node:test";
import assert from "node:assert/strict";
import { randomOtp, secureCode } from "../lib/crypto.js";
import { haversineKm, validateCoordinate } from "../lib/distance.js";

 test("OTP and handover codes are always four numeric digits", () => {
  for (let i = 0; i < 500; i += 1) {
    assert.match(randomOtp(), /^\d{4}$/);
    assert.match(secureCode(), /^\d{4}$/);
  }
});

test("coordinate validation accepts valid India coordinates and rejects out-of-range input", () => {
  assert.deepEqual(validateCoordinate({ latitude: 28.6139, longitude: 77.209 }), { latitude: 28.6139, longitude: 77.209 });
  assert.throws(() => validateCoordinate({ latitude: 91, longitude: 0 }));
  assert.throws(() => validateCoordinate({ latitude: 0, longitude: 181 }));
});

test("Haversine distance is symmetric and zero for identical points", () => {
  const a = { latitude: 28.6139, longitude: 77.209 };
  const b = { latitude: 19.076, longitude: 72.8777 };
  assert.equal(haversineKm(a, a), 0);
  assert.ok(Math.abs(haversineKm(a, b) - haversineKm(b, a)) < 1e-9);
  assert.ok(haversineKm(a, b) > 1000);
});
