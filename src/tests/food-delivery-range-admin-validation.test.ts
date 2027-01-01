import test from "node:test";
import assert from "node:assert/strict";
import { validateExtendedFoodDeliveryRadiusForOutlets } from "../services/foodDeliveryRange.service.js";

const pricing = { maxDeliveryRadiusKm: 7 };
const outlet = (id: string, radius: number, latitude = 23.1, longitude = 72.5) => ({ _id: id, latitude, longitude, maxDeliveryRadiusKm: radius });

test("extended range may exceed an outlet's actual effective normal radius below 7 km", () => {
  const result = validateExtendedFoodDeliveryRadiusForOutlets({
    extendedMaxRadiusKm: 6.5, outlets: [outlet("outlet-5km", 5)], pricing, serviceabilityMaxRadiusKm: 7,
  });
  assert.equal(result.maximumEffectiveNormalRadiusKm, 5);
});

test("extended range below the effective normal radius is rejected", () => {
  assert.throws(() => validateExtendedFoodDeliveryRadiusForOutlets({
    extendedMaxRadiusKm: 6, outlets: [outlet("outlet-7km", 7)], pricing, serviceabilityMaxRadiusKm: 7,
  }), /greater than the effective normal delivery radius/);
});

test("effective radius uses the strictest environment, pricing, serviceability and outlet limits", () => {
  const result = validateExtendedFoodDeliveryRadiusForOutlets({
    extendedMaxRadiusKm: 6, outlets: [outlet("outlet-a", 6), outlet("outlet-b", 4)],
    pricing: { maxDeliveryRadiusKm: 5 }, serviceabilityMaxRadiusKm: 6,
  });
  assert.equal(result.maximumEffectiveNormalRadiusKm, 5);
  assert.deepEqual(result.outletRadii.map((row) => row.normalMaxRadiusKm), [5, 4]);
});

test("multiple outlets are all validated before a platform-wide extended radius is accepted", () => {
  assert.throws(() => validateExtendedFoodDeliveryRadiusForOutlets({
    extendedMaxRadiusKm: 5.5, outlets: [outlet("outlet-a", 4), outlet("outlet-b", 6)],
    pricing, serviceabilityMaxRadiusKm: 7,
  }), /every active outlet/);
});

test("an invalid or missing active outlet configuration fails closed", () => {
  assert.throws(() => validateExtendedFoodDeliveryRadiusForOutlets({
    extendedMaxRadiusKm: 8, outlets: [], pricing, serviceabilityMaxRadiusKm: 7,
  }), /at least one active outlet/);
  assert.throws(() => validateExtendedFoodDeliveryRadiusForOutlets({
    extendedMaxRadiusKm: 8, outlets: [outlet("bad-outlet", 4, Number.NaN, 72)], pricing, serviceabilityMaxRadiusKm: 7,
  }), /unavailable coordinates/);
  assert.throws(() => validateExtendedFoodDeliveryRadiusForOutlets({
    extendedMaxRadiusKm: 8, outlets: [{ _id: "null-coordinate", latitude: null, longitude: 72, maxDeliveryRadiusKm: 4 }], pricing, serviceabilityMaxRadiusKm: 7,
  }), /unavailable coordinates/);
});

test("platform safety maximum remains enforced", () => {
  assert.throws(() => validateExtendedFoodDeliveryRadiusForOutlets({
    extendedMaxRadiusKm: 101, outlets: [outlet("outlet-a", 5)], pricing, serviceabilityMaxRadiusKm: 7,
  }), /no greater than 100 km/);
});
