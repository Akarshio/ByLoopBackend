import test from "node:test";
import assert from "node:assert/strict";
import { ProcessRouteSemaphore, createGoogleFoodRoutesClient } from "../services/googleFoodRoutesClient.ts";

const origin = { latitude: 22.301, longitude: 73.101 };
const destination = { latitude: 22.401, longitude: 73.201 };
const goodResponse = () => new Response(JSON.stringify({ routes: [{ distanceMeters: 1500, duration: "90s" }] }), { status: 200 });
const tick = () => new Promise(resolve => setTimeout(resolve, 0));

function codedError(code) {
  const error = new Error(code);
  error.code = code;
  return error;
}

test("semaphore is FIFO, hands permits on release, and release is idempotent", async () => {
  const semaphore = new ProcessRouteSemaphore(1, 4);
  const firstRelease = await semaphore.acquire();
  const order = [];
  const firstQueued = semaphore.acquire().then(release => { order.push(1); return release; });
  const secondQueued = semaphore.acquire().then(release => { order.push(2); return release; });
  assert.equal(semaphore.snapshot().pending, 2);
  firstRelease();
  firstRelease();
  const releaseOne = await firstQueued;
  assert.deepEqual(order, [1]);
  releaseOne();
  const releaseTwo = await secondQueued;
  assert.deepEqual(order, [1, 2]);
  releaseTwo();
  assert.equal(semaphore.snapshot().active, 0);
  assert.equal(semaphore.snapshot().pending, 0);
});

test("cancelled queue waiter is removed immediately and never consumes a later permit", async () => {
  const semaphore = new ProcessRouteSemaphore(1, 4);
  const releaseActive = await semaphore.acquire();
  const controller = new AbortController();
  const queued = semaphore.acquire(controller.signal);
  assert.equal(semaphore.snapshot().pending, 1);
  controller.abort(codedError("FOOD_ROUTE_REQUEST_ABORTED"));
  await assert.rejects(queued, error => error.code === "FOOD_ROUTE_REQUEST_ABORTED");
  assert.equal(semaphore.snapshot().pending, 0);
  releaseActive();
  assert.equal(semaphore.snapshot().active, 0);
  assert.equal(semaphore.snapshot().cancelledWaiters, 1);
});

test("queue deadline is distinguished from provider failure and capacity is bounded", async () => {
  const semaphore = new ProcessRouteSemaphore(1, 1);
  const releaseActive = await semaphore.acquire();
  const timed = new AbortController();
  const timedWaiter = semaphore.acquire(timed.signal);
  const overflow = semaphore.acquire();
  await assert.rejects(overflow, error => error.code === "FOOD_ROUTE_CAPACITY_EXCEEDED" && error.status === 503);
  timed.abort(new (class extends Error { constructor() { super("queue timeout"); this.code = "FOOD_ROUTE_QUEUE_TIMEOUT"; } })());
  await assert.rejects(timedWaiter, error => error.code === "FOOD_ROUTE_QUEUE_TIMEOUT");
  releaseActive();
  assert.equal(semaphore.snapshot().pending, 0);
  assert.equal(semaphore.snapshot().active, 0);
  assert.equal(semaphore.snapshot().queueTimeouts, 1);
  assert.equal(semaphore.snapshot().rejectedPending, 1);
});

test("one cancelled single-flight caller does not cancel a provider request still needed by another caller", async () => {
  let finish;
  let providerSignal;
  let calls = 0;
  const client = createGoogleFoodRoutesClient({ apiKey: () => "test", fetchImpl: async (_url, init) => {
    calls += 1;
    providerSignal = init.signal;
    await new Promise(resolve => { finish = resolve; });
    return goodResponse();
  } });
  const cancelled = new AbortController();
  const first = client.getFoodDriveRoute(origin, destination, { signal: cancelled.signal });
  const second = client.getFoodDriveRoute(origin, destination);
  await tick();
  assert.equal(calls, 1);
  cancelled.abort(codedError("FOOD_ROUTE_REQUEST_ABORTED"));
  await assert.rejects(first, error => error.code === "FOOD_ROUTE_REQUEST_ABORTED");
  assert.equal(providerSignal.aborted, false);
  finish();
  const result = await second;
  assert.equal(result.distanceMeters, 1500);
  assert.equal(providerSignal.aborted, false);
  assert.equal(client.getMetrics().inFlightRequests, 0);
});

test("all single-flight consumers cancelling aborts provider work and leaves no in-flight entry", async () => {
  let providerSignal;
  let calls = 0;
  const client = createGoogleFoodRoutesClient({ apiKey: () => "test", fetchImpl: async (_url, init) => {
    calls += 1;
    providerSignal = init.signal;
    return new Promise((_resolve, reject) => init.signal.addEventListener("abort", () => reject(init.signal.reason), { once: true }));
  } });
  const a = new AbortController();
  const b = new AbortController();
  const first = client.getFoodDriveRoute(origin, destination, { signal: a.signal });
  const second = client.getFoodDriveRoute(origin, destination, { signal: b.signal });
  await tick();
  a.abort(codedError("FOOD_ROUTE_REQUEST_ABORTED"));
  await assert.rejects(first);
  assert.equal(providerSignal.aborted, false);
  b.abort(codedError("FOOD_ROUTE_REQUEST_ABORTED"));
  await assert.rejects(second, error => error.code === "FOOD_ROUTE_REQUEST_ABORTED");
  await tick();
  assert.equal(providerSignal.aborted, true);
  assert.equal(calls, 1);
  assert.equal(client.getMetrics().inFlightRequests, 0);
  assert.equal(client.getMetrics().cacheEntries, 0);
});

test("cancelled queued single-flight operation does not start provider work after a permit is released", async () => {
  const max = 16;
  let active = 0;
  let calls = 0;
  const releases = [];
  const client = createGoogleFoodRoutesClient({ apiKey: () => "test", fetchImpl: async (_url, init) => {
    calls += 1;
    active += 1;
    return new Promise((resolve, reject) => {
      releases.push(() => { active -= 1; resolve(goodResponse()); });
      init.signal.addEventListener("abort", () => { active -= 1; reject(init.signal.reason); }, { once: true });
    });
  } });
  const occupied = Array.from({ length: max }, (_, index) => client.getFoodDriveRoute(
    { latitude: 22.0 + index / 1000, longitude: 73.0 }, destination, { forceRefresh: true },
  ));
  for (let attempt = 0; attempt < 100 && active < max; attempt += 1) await tick();
  assert.equal(active, max);
  const controller = new AbortController();
  const queued = client.getFoodDriveRoute({ latitude: 22.9, longitude: 73.9 }, destination, { signal: controller.signal });
  for (let attempt = 0; attempt < 100 && client.getMetrics().provider.pendingProviderWaiters === 0; attempt += 1) await tick();
  assert.ok(client.getMetrics().provider.pendingProviderWaiters > 0);
  controller.abort(codedError("FOOD_ROUTE_REQUEST_ABORTED"));
  await assert.rejects(queued, error => error.code === "FOOD_ROUTE_REQUEST_ABORTED");
  assert.equal(client.getMetrics().provider.pendingProviderWaiters, 0);
  for (const release of [...releases]) release();
  await Promise.all(occupied);
  await tick();
  assert.equal(calls, max);
  assert.equal(active, 0);
  assert.equal(client.getMetrics().provider.activeProviderCalls, 0);
});

test("end-to-end deadline includes provider time and clears the in-flight entry", async () => {
  const client = createGoogleFoodRoutesClient({
    apiKey: () => "test",
    operationTimeoutMs: 20,
    fetchImpl: async (_url, init) => new Promise((_resolve, reject) => {
      init.signal.addEventListener("abort", () => reject(init.signal.reason), { once: true });
    }),
  });
  await assert.rejects(client.getFoodDriveRoute(origin, destination), error => error.code === "FOOD_ROUTE_OPERATION_TIMEOUT");
  assert.equal(client.getMetrics().inFlightRequests, 0);
  assert.equal(client.getMetrics().provider.activeProviderCalls, 0);
});
