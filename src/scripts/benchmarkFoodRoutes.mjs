import { writeFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { dirname, resolve } from "node:path";
import { createGoogleFoodRoutesClient, GOOGLE_FOOD_ROUTE_MAX_CONCURRENCY } from "../services/googleFoodRoutesClient.ts";
import { mapWithConcurrency } from "../lib/bounded.ts";

const SCRIPT_DIR = dirname(fileURLToPath(import.meta.url));
const OUTPUT_PATH = resolve(SCRIPT_DIR, "../../docs/PHASE1-food-routing-mock-benchmark.json");
const ROUTES_URL = "https://routes.googleapis.com/directions/v2:computeRoutes";
const DELAY_MS = 5;
const CACHE_TTL_MS = 30_000;
const CACHE_MAX_ENTRIES = 500;
const outletCounts = [5, 25, 50, 100];
const customerCounts = [2, 5, 20];
const GROUP_WORKERS = 4;
const OUTLET_WORKERS = 4;

function percentile(values, p) {
  if (!values.length) return null;
  const sorted = [...values].sort((a, b) => a - b);
  return Number(sorted[Math.min(sorted.length - 1, Math.ceil(p * sorted.length) - 1)].toFixed(2));
}

function summarize(values) {
  return { p50Ms: percentile(values, 0.50), p95Ms: percentile(values, 0.95), p99Ms: percentile(values, 0.99), sampleCount: values.length };
}

function coordinates(outletIndex, customerIndex, scenarioIndex = 0) {
  return {
    origin: { latitude: 22.20 + (scenarioIndex * 10_000 + outletIndex) / 100_000, longitude: 73.10 + outletIndex / 120_000 },
    destination: { latitude: 22.30 + (scenarioIndex * 1_000 + customerIndex) / 10_000, longitude: 73.20 + customerIndex / 12_000 },
  };
}

function makeMockFetch() {
  let calls = 0;
  let windowCalls = 0;
  let active = 0;
  let windowMaxActive = 0;
  const fetchImpl = async (_url, _init) => {
    calls += 1;
    windowCalls += 1;
    active += 1;
    windowMaxActive = Math.max(windowMaxActive, active);
    await new Promise(resolve => setTimeout(resolve, DELAY_MS));
    active -= 1;
    return new Response(JSON.stringify({ routes: [{ distanceMeters: 1250, duration: "75s" }] }), { status: 200, headers: { "content-type": "application/json" } });
  };
  return {
    fetchImpl,
    get calls() { return calls; },
    get windowCalls() { return windowCalls; },
    get windowMaxActive() { return windowMaxActive; },
    resetWindow() { windowCalls = 0; windowMaxActive = active; },
  };
}

function buildWorkload(restaurantCount, outletsPerRestaurant, customerCount, scenarioIndex = 0) {
  return Array.from({ length: customerCount }, (_, customerIndex) =>
    Array.from({ length: restaurantCount }, (_, restaurantIndex) =>
      Array.from({ length: outletsPerRestaurant }, (_, outletIndex) => coordinates(
        restaurantIndex * outletsPerRestaurant + outletIndex,
        customerIndex,
        scenarioIndex,
      ))));
}

async function runLegacyListingWorkload(restaurantCount, customerCount, cacheMode) {
  const mock = makeMockFetch();
  const cache = new Map();
  const now = () => Date.now();
  const getRoute = async (origin, destination) => {
    const key = `${origin.latitude.toFixed(6)},${origin.longitude.toFixed(6)}>${destination.latitude.toFixed(6)},${destination.longitude.toFixed(6)}`;
    const cached = cache.get(key);
    if (cached && cached.expiresAt > now()) return cached.value;
    const response = await mock.fetchImpl(ROUTES_URL, {});
    if (!response.ok) throw new Error("mock route unavailable");
    const payload = await response.json();
    const value = payload.routes[0];
    cache.set(key, { value, expiresAt: now() + CACHE_TTL_MS });
    if (cache.size > CACHE_MAX_ENTRIES) {
      const current = now();
      for (const [cachedKey, entry] of cache) if (entry.expiresAt <= current) cache.delete(cachedKey);
      while (cache.size > CACHE_MAX_ENTRIES) cache.delete(cache.keys().next().value);
    }
    return value;
  };
  const allPairs = buildWorkload(restaurantCount, 1, customerCount);
  if (cacheMode === "warm") {
    await mapWithConcurrency(allPairs.flat(2), GOOGLE_FOOD_ROUTE_MAX_CONCURRENCY, pair => getRoute(pair.origin, pair.destination));
  }
  mock.resetWindow();
  const latencies = await Promise.all(allPairs.map(async (groups) => {
    const started = performance.now();
    // The previous production loop awaited each restaurant in order while
    // chooseOutlet evaluated that restaurant's outlet candidates in parallel.
    for (const outlets of groups) await Promise.all(outlets.map(pair => getRoute(pair.origin, pair.destination)));
    return performance.now() - started;
  }));
  return { listingLatency: summarize(latencies), providerRequests: mock.windowCalls, maxConcurrentProviderRequests: mock.windowMaxActive };
}

async function runOptimizedListingWorkload(restaurantCount, outletsPerRestaurant, customerCount, cacheMode, scenarioIndex = 0) {
  const mock = makeMockFetch();
  const client = createGoogleFoodRoutesClient({ apiKey: () => "benchmark-only", fetchImpl: mock.fetchImpl });
  const allPairs = buildWorkload(restaurantCount, outletsPerRestaurant, customerCount, scenarioIndex);
  if (cacheMode === "warm") {
    await mapWithConcurrency(allPairs.flat(2), GOOGLE_FOOD_ROUTE_MAX_CONCURRENCY, pair => client.getFoodDriveRoute(pair.origin, pair.destination));
  }
  mock.resetWindow();
  const metricsBefore = client.getMetrics();
  const appWork = { activeRouteTasks: 0, maxRouteTasks: 0, activeGroupTasks: 0, maxGroupTasks: 0, activeOutletTasks: 0, maxOutletTasks: 0 };
  const latencies = await Promise.all(allPairs.map(async (groups) => {
    const started = performance.now();
    await mapWithConcurrency(groups, GROUP_WORKERS, async (outlets) => {
      appWork.activeGroupTasks += 1;
      appWork.maxGroupTasks = Math.max(appWork.maxGroupTasks, appWork.activeGroupTasks);
      try {
        await mapWithConcurrency(outlets, OUTLET_WORKERS, async pair => {
          appWork.activeOutletTasks += 1;
          appWork.maxOutletTasks = Math.max(appWork.maxOutletTasks, appWork.activeOutletTasks);
          appWork.activeRouteTasks += 1;
          appWork.maxRouteTasks = Math.max(appWork.maxRouteTasks, appWork.activeRouteTasks);
          try { return await client.getFoodDriveRoute(pair.origin, pair.destination); }
          finally {
            appWork.activeRouteTasks -= 1;
            appWork.activeOutletTasks -= 1;
          }
        });
      } finally {
        appWork.activeGroupTasks -= 1;
      }
    });
    return performance.now() - started;
  }));
  const metrics = client.getMetrics();
  return {
    listingLatency: summarize(latencies),
    providerRequests: mock.windowCalls,
    maxConcurrentProviderRequests: mock.windowMaxActive,
    maxPendingProviderWaiters: metrics.provider.maximumPendingProviderWaiters,
    applicationWork: appWork,
    cache: metrics,
    measuredCacheHits: metrics.cacheHits - metricsBefore.cacheHits,
    measuredInFlightJoins: metrics.inFlightJoins - metricsBefore.inFlightJoins,
  };
}

const results = [];
for (const restaurantCount of outletCounts) {
  for (const customerCount of customerCounts) {
    for (const cacheMode of ["cold", "warm"]) {
      const before = await runLegacyListingWorkload(restaurantCount, customerCount, cacheMode);
      const after = await runOptimizedListingWorkload(restaurantCount, 1, customerCount, cacheMode, results.length + 1);
      results.push({ restaurantCount, outletsPerRestaurant: 1, concurrentCustomers: customerCount, cacheMode, before, after });
    }
  }
}

const stressConfigurations = [
  { restaurants: 5, outletsPerRestaurant: 1, customers: 5 },
  { restaurants: 25, outletsPerRestaurant: 1, customers: 5 },
  { restaurants: 50, outletsPerRestaurant: 3, customers: 5 },
  { restaurants: 100, outletsPerRestaurant: 4, customers: 20 },
];
const stressResults = [];
for (let index = 0; index < stressConfigurations.length; index += 1) {
  const scenario = stressConfigurations[index];
  const after = await runOptimizedListingWorkload(scenario.restaurants, scenario.outletsPerRestaurant, scenario.customers, "cold", 100 + index);
  stressResults.push({ ...scenario, totalOutletRoutes: scenario.restaurants * scenario.outletsPerRestaurant * scenario.customers, after });
}

const maxObservedProviderConcurrency = Math.max(0, ...results.map(row => row.after.maxConcurrentProviderRequests), ...stressResults.map(row => row.after.maxConcurrentProviderRequests));
const maxObservedPendingWaiters = Math.max(0, ...results.map(row => row.after.maxPendingProviderWaiters), ...stressResults.map(row => row.after.maxPendingProviderWaiters));
const maxApplicationRouteTasks = Math.max(0, ...results.map(row => row.after.applicationWork.maxRouteTasks), ...stressResults.map(row => row.after.applicationWork.maxRouteTasks));

const report = {
  benchmark: "mocked restaurant-discovery and route-scheduling benchmark; not live Google, Redis, MongoDB, or Express endpoint latency",
  workloadShape: "24 one-outlet restaurant discovery combinations plus 4 multi-outlet queue/backpressure stress scenarios",
  mockProviderDelayMs: DELAY_MS,
  routeCache: { ttlMs: CACHE_TTL_MS, maxEntries: CACHE_MAX_ENTRIES },
  configuredMaximumProviderConcurrency: GOOGLE_FOOD_ROUTE_MAX_CONCURRENCY,
  observedMaximumProviderConcurrency: maxObservedProviderConcurrency,
  maximumPendingProviderWaitersObserved: maxObservedPendingWaiters,
  maximumApplicationRouteTasksObserved: maxApplicationRouteTasks,
  applicationScheduler: { restaurantGroupWorkersPerListing: GROUP_WORKERS, outletRouteWorkersPerGroup: OUTLET_WORKERS },
  scenarioCount: results.length,
  queueSaturationTests: {
    count: stressResults.length,
    passed: maxObservedProviderConcurrency <= GOOGLE_FOOD_ROUTE_MAX_CONCURRENCY && maxApplicationRouteTasks <= 20 * GROUP_WORKERS * OUTLET_WORKERS,
    maximumPendingWaiters: maxObservedPendingWaiters,
    providerConcurrencyWithinConfiguredLimit: maxObservedProviderConcurrency <= GOOGLE_FOOD_ROUTE_MAX_CONCURRENCY,
  },
  multiOutletStressScenarios: stressResults,
  scenarios: results,
};

await writeFile(OUTPUT_PATH, `${JSON.stringify(report, null, 2)}\n`, "utf8");
console.log(JSON.stringify({
  output: "docs/PHASE1-food-routing-mock-benchmark.json",
  scenarioCount: report.scenarioCount,
  multiOutletStressScenarioCount: stressResults.length,
  configuredMaximumProviderConcurrency: report.configuredMaximumProviderConcurrency,
  observedMaximumProviderConcurrency: report.observedMaximumProviderConcurrency,
  maximumPendingProviderWaitersObserved: report.maximumPendingProviderWaitersObserved,
  maximumApplicationRouteTasksObserved: report.maximumApplicationRouteTasksObserved,
  queueSaturationTests: report.queueSaturationTests,
}, null, 2));
