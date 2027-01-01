import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { GOOGLE_FOOD_ROUTE_MAX_CONCURRENCY } from "../services/googleFoodRoutesClient.ts";

const benchmark = JSON.parse(await readFile(new URL("../../docs/PHASE1-food-routing-mock-benchmark.json", import.meta.url), "utf8"));

test("benchmark configured concurrency matches the actual Google Routes client configuration", () => {
  assert.equal(benchmark.configuredMaximumProviderConcurrency, GOOGLE_FOOD_ROUTE_MAX_CONCURRENCY);
  assert.equal(benchmark.observedMaximumProviderConcurrency, 16);
  assert.ok(benchmark.observedMaximumProviderConcurrency <= GOOGLE_FOOD_ROUTE_MAX_CONCURRENCY);
});

test("benchmark retains 24 standard scenarios and includes multi-outlet queue stress scenarios", () => {
  assert.equal(benchmark.scenarioCount, 24);
  assert.equal(benchmark.scenarios.length, 24);
  assert.equal(benchmark.multiOutletStressScenarios.length, 4);
  assert.equal(benchmark.queueSaturationTests.count, 4);
  assert.equal(benchmark.queueSaturationTests.passed, true);
  assert.ok(benchmark.maximumPendingProviderWaitersObserved > 0);
  assert.ok(benchmark.maximumApplicationRouteTasksObserved <= 20 * 4 * 4);
});
