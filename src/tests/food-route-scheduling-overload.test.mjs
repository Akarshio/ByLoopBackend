import test from "node:test";
import assert from "node:assert/strict";
import { mapWithConcurrency } from "../lib/bounded.ts";
import { mapOutletRangeForListing, mapServiceabilityOutletRanges, CUSTOMER_SERVICEABILITY_RANGE_WORKERS } from "../services/foodDeliveryRange.service.ts";
import { HttpError } from "../lib/errors.js";
import { createRequestAbortSignal, errorHandler } from "../lib/http.js";
import { EventEmitter } from "node:events";
import { GOOGLE_FOOD_ROUTE_MAX_CONCURRENCY, createGoogleFoodRoutesClient } from "../services/googleFoodRoutesClient.ts";

const input = {
  outlet: { latitude: 22.30, longitude: 73.18, maxDeliveryRadiusKm: 10 },
  destination: { latitude: 22.31, longitude: 73.19 },
  pricing: { maxDeliveryRadiusKm: 10 },
  unlockConfig: { enabled: true, feePaise: 1000, extendedMaxRadiusKm: 15 },
};

function codedHttpError(code, status = 503) {
  return new HttpError(status, "retryable test error", code, { retryable: true });
}

test("mapWithConcurrency keeps bounded workers, stable order, and stops creating tasks after failure", async () => {
  const values = Array.from({ length: 100 }, (_, index) => index);
  let active = 0;
  let maximum = 0;
  const result = await mapWithConcurrency(values, 4, async (value) => {
    active += 1;
    maximum = Math.max(maximum, active);
    await new Promise(resolve => setTimeout(resolve, value % 3));
    active -= 1;
    return value * 2;
  });
  assert.deepEqual(result, values.map(value => value * 2));
  assert.equal(maximum, 4);

  let started = 0;
  await assert.rejects(mapWithConcurrency(values, 3, async value => {
    started += 1;
    if (value === 1) throw new Error("stop scheduling");
    await new Promise(resolve => setTimeout(resolve, 2));
    return value;
  }));
  assert.ok(started < values.length, `started ${started} tasks despite the first failure`);
});

test("discovery range mapping propagates local capacity and queue deadline errors", async () => {
  for (const code of ["FOOD_ROUTE_CAPACITY_EXCEEDED", "FOOD_ROUTE_QUEUE_TIMEOUT", "FOOD_ROUTE_OPERATION_TIMEOUT"]) {
    await assert.rejects(mapOutletRangeForListing({
      ...input,
      routeProvider: async () => { throw codedHttpError(code); },
    }), error => error.code === code && error.status === 503);
  }
});

test("customer location serviceability returns every outlet in input order and propagates overload instead of a blocked result", async () => {
  const outlets = Array.from({ length: 50 }, (_, index) => ({
    _id: `outlet-${index}`,
    latitude: 22.2 + index / 100_000,
    longitude: 73.1,
  }));
  const evaluated = await mapServiceabilityOutletRanges({
    outlets,
    destination: input.destination,
    pricing: input.pricing,
    unlockConfig: input.unlockConfig,
    routeProvider: async () => ({ distanceMeters: 1000, durationSeconds: 60, travelMode: "DRIVE", routingPreference: "TRAFFIC_AWARE" }),
  });
  assert.equal(evaluated.length, outlets.length);
  assert.deepEqual(evaluated.map(row => row.outlet._id), outlets.map(row => row._id));
  assert.ok(evaluated.every(row => row.range.status === "SERVICEABLE"));

  let started = 0;
  await assert.rejects(mapServiceabilityOutletRanges({
    outlets,
    destination: input.destination,
    pricing: input.pricing,
    unlockConfig: input.unlockConfig,
    routeProvider: async () => {
      started += 1;
      if (started === 1) throw codedHttpError("FOOD_ROUTE_CAPACITY_EXCEEDED");
      await new Promise(resolve => setTimeout(resolve, 2));
      return { distanceMeters: 1000, durationSeconds: 60, travelMode: "DRIVE", routingPreference: "TRAFFIC_AWARE" };
    },
  }), error => error.code === "FOOD_ROUTE_CAPACITY_EXCEEDED");
  assert.ok(started <= CUSTOMER_SERVICEABILITY_RANGE_WORKERS, `started ${started} serviceability routes`);
});

test("HTTP caller disconnect aborts route work and normal response close does not", () => {
  const req = new EventEmitter();
  req.aborted = false;
  const res = new EventEmitter();
  res.destroyed = false;
  res.writableEnded = true;
  const normal = createRequestAbortSignal(req, res);
  res.emit("close");
  assert.equal(normal.signal.aborted, false);
  normal.dispose();
  assert.equal(req.listenerCount("aborted"), 0);
  assert.equal(res.listenerCount("close"), 0);

  const req2 = new EventEmitter();
  req2.aborted = false;
  const res2 = new EventEmitter();
  res2.destroyed = false;
  res2.writableEnded = false;
  const disconnected = createRequestAbortSignal(req2, res2);
  req2.emit("aborted");
  assert.equal(disconnected.signal.aborted, true);
  assert.equal(disconnected.signal.reason.code, "FOOD_ROUTE_REQUEST_ABORTED");
  disconnected.dispose();
  assert.equal(req2.listenerCount("aborted"), 0);
  assert.equal(res2.listenerCount("close"), 0);
});

test("HTTP error handling returns a retryable 503 and Retry-After for route overload", async () => {
  const responseState = { statusCode: 0, headers: {}, body: null, destroyed: false,
    setHeader(name, value) { this.headers[name] = value; },
    status(value) { this.statusCode = value; return this; },
    json(value) { this.body = value; return this; },
  };
  errorHandler(codedHttpError("FOOD_ROUTE_QUEUE_TIMEOUT"), { aborted: false }, responseState, () => {});
  assert.equal(responseState.statusCode, 503);
  assert.equal(responseState.headers["Retry-After"], "1");
  assert.equal(responseState.body.code, "FOOD_ROUTE_QUEUE_TIMEOUT");
  assert.equal(responseState.body.details.retryable, true);
});

test("genuine route failure and invalid route remain blocked outlet results", async () => {
  for (const code of ["FOOD_ROUTE_UNAVAILABLE", "FOOD_ROUTE_INVALID"]) {
    const result = await mapOutletRangeForListing({
      ...input,
      routeProvider: async () => { throw codedHttpError(code); },
    });
    assert.equal(result.status, "ROUTE_UNAVAILABLE");
    assert.equal(result.blocked, true);
    assert.equal(result.eligibleForUnlock, false);
  }
});

test("multi-outlet discovery stress keeps process provider calls and application workers bounded", { timeout: 120_000 }, async () => {
  const mock = (() => {
    let active = 0;
    let maximumActive = 0;
    let calls = 0;
    return {
      get calls() { return calls; },
      get maximumActive() { return maximumActive; },
      fetchImpl: async () => {
        calls += 1;
        active += 1;
        maximumActive = Math.max(maximumActive, active);
        await new Promise(resolve => setTimeout(resolve, 1));
        active -= 1;
        return new Response(JSON.stringify({ routes: [{ distanceMeters: 1250, duration: "75s" }] }), { status: 200 });
      },
    };
  })();
  const client = createGoogleFoodRoutesClient({ apiKey: () => "test-only", fetchImpl: mock.fetchImpl });
  const configurations = [
    { restaurants: 5, outletsPerRestaurant: 1, customers: 5 },
    { restaurants: 25, outletsPerRestaurant: 1, customers: 5 },
    { restaurants: 50, outletsPerRestaurant: 3, customers: 5 },
    { restaurants: 100, outletsPerRestaurant: 4, customers: 20 },
  ];
  let applicationActive = 0;
  let maximumApplicationActive = 0;
  let totalExpectedRoutes = 0;
  let maxScenarioApplicationBound = 0;

  for (let scenarioIndex = 0; scenarioIndex < configurations.length; scenarioIndex += 1) {
    const scenario = configurations[scenarioIndex];
    const outletTotal = scenario.restaurants * scenario.outletsPerRestaurant;
    totalExpectedRoutes += outletTotal * scenario.customers;
    maxScenarioApplicationBound = Math.max(maxScenarioApplicationBound, scenario.customers * 4 * 4);
    const listings = await mapWithConcurrency(Array.from({ length: scenario.customers }, (_, index) => index), scenario.customers, async (customerIndex) => {
      const groups = Array.from({ length: scenario.restaurants }, (_, groupIndex) => groupIndex);
      return mapWithConcurrency(groups, 4, async (groupIndex) => {
        const outlets = Array.from({ length: scenario.outletsPerRestaurant }, (_, outletIndex) => outletIndex);
        return mapWithConcurrency(outlets, 4, async (outletIndex) => {
          applicationActive += 1;
          maximumApplicationActive = Math.max(maximumApplicationActive, applicationActive);
          try {
            const absoluteOutlet = groupIndex * scenario.outletsPerRestaurant + outletIndex;
            const origin = { latitude: 22.1 + (scenarioIndex * 1000 + absoluteOutlet) / 100_000, longitude: 73.1 + absoluteOutlet / 120_000 };
            const destination = { latitude: 22.3 + (scenarioIndex * 100 + customerIndex) / 10_000, longitude: 73.2 + customerIndex / 12_000 };
            const route = await client.getFoodDriveRoute(origin, destination);
            return route.distanceMeters;
          } finally {
            applicationActive -= 1;
          }
        });
      });
    });
    assert.equal(listings.length, scenario.customers);
    assert.ok(listings.every(groups => groups.length === scenario.restaurants));
  }

  assert.equal(mock.calls, totalExpectedRoutes, "each unique cold route should be evaluated exactly once");
  assert.ok(mock.maximumActive <= GOOGLE_FOOD_ROUTE_MAX_CONCURRENCY, `provider active ${mock.maximumActive} exceeded ${GOOGLE_FOOD_ROUTE_MAX_CONCURRENCY}`);
  assert.ok(maximumApplicationActive <= maxScenarioApplicationBound, `application route tasks ${maximumApplicationActive} exceeded ${maxScenarioApplicationBound}`);
  assert.equal(applicationActive, 0);
  assert.equal(client.getMetrics().provider.activeProviderCalls, 0);
  assert.equal(client.getMetrics().provider.pendingProviderWaiters, 0);
});

test("metrics expose queue, provider, operation, cancellation, and concurrency distributions", async () => {
  const client = createGoogleFoodRoutesClient({ apiKey: () => "test", fetchImpl: async () => new Response(JSON.stringify({ routes: [{ distanceMeters: 1200, duration: "80s" }] }), { status: 200 }) });
  await client.getFoodDriveRoute({ latitude: 22.501, longitude: 73.501 }, { latitude: 22.601, longitude: 73.601 });
  const provider = client.getMetrics().provider;
  assert.ok(provider.queueWaitDurationMs.sampleCount >= 1);
  assert.ok(provider.providerHttpDurationMs.sampleCount >= 1);
  assert.ok(provider.totalRouteOperationDurationMs.sampleCount >= 1);
  assert.equal(typeof provider.maximumPendingProviderWaiters, "number");
  assert.equal(typeof provider.cancelledQueueWaiters, "number");
  assert.equal(typeof provider.queueTimeouts, "number");
  assert.equal(provider.concurrencyLimit, GOOGLE_FOOD_ROUTE_MAX_CONCURRENCY);
});
