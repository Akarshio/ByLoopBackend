import test from 'node:test';
import assert from 'node:assert/strict';
import { createGoogleFoodRoutesClient } from '../services/googleFoodRoutesClient.ts';

const origin = { latitude: 22.3072, longitude: 73.1812 };
const destination = { latitude: 22.2958, longitude: 73.2057 };
const response = (body, status = 200) => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });

test('Google Routes request uses the exact coordinates, DRIVE, TRAFFIC_AWARE and requested response fields', async () => {
  let request;
  const client = createGoogleFoodRoutesClient({ apiKey: () => 'unit-test-google-key', fetchImpl: async (url, init) => { request = { url, init }; return response({ routes: [{ distanceMeters: 4321, duration: '123.4s' }] }); } });
  const route = await client.getFoodDriveRoute(origin, destination, { forceRefresh: true });
  assert.equal(request.url, 'https://routes.googleapis.com/directions/v2:computeRoutes');
  assert.equal(request.init.method, 'POST');
  assert.equal(request.init.headers['X-Goog-Api-Key'], 'unit-test-google-key');
  assert.equal(request.init.headers['X-Goog-FieldMask'], 'routes.distanceMeters,routes.duration');
  const body = JSON.parse(request.init.body);
  assert.deepEqual(body.origin.location.latLng, origin);
  assert.deepEqual(body.destination.location.latLng, destination);
  assert.equal(body.travelMode, 'DRIVE');
  assert.equal(body.routingPreference, 'TRAFFIC_AWARE');
  assert.deepEqual(route, { distanceMeters: 4321, durationSeconds: 124, travelMode: 'DRIVE', routingPreference: 'TRAFFIC_AWARE' });
});


test('Bike Ride pickup requests use the TWO_WHEELER road mode without contaminating the Food DRIVE cache', async () => {
  const bodies = [];
  const client = createGoogleFoodRoutesClient({ apiKey: () => 'key', fetchImpl: async (_url, init) => {
    bodies.push(JSON.parse(init.body));
    return response({ routes: [{ distanceMeters: 1800 + bodies.length, duration: `${80 + bodies.length}s` }] });
  } });
  const food = await client.getFoodDriveRoute(origin, destination);
  const ride = await client.getCaptainPickupRoute(origin, destination, 'TWO_WHEELER');
  const foodCached = await client.getFoodDriveRoute(origin, destination);
  assert.equal(bodies.length, 2, 'travel modes must have separate semantic cache keys');
  assert.equal(bodies[0].travelMode, 'DRIVE');
  assert.equal(bodies[1].travelMode, 'TWO_WHEELER');
  assert.equal(food.travelMode, 'DRIVE');
  assert.equal(ride.travelMode, 'TWO_WHEELER');
  assert.equal(foodCached.distanceMeters, food.distanceMeters);
  assert.equal(ride.routingPreference, 'TRAFFIC_AWARE');
});

test('fractional Google durations round upward and malformed or missing route fields fail closed', async () => {
  const good = createGoogleFoodRoutesClient({ apiKey: () => 'key', fetchImpl: async () => response({ routes: [{ distanceMeters: 1000, duration: '1.01s' }] }) });
  assert.equal((await good.getFoodDriveRoute(origin, destination, { forceRefresh: true })).durationSeconds, 2);
  for (const body of [
    { routes: [] }, { routes: [{ duration: '12s' }] }, { routes: [{ distanceMeters: 0, duration: '12s' }] },
    { routes: [{ distanceMeters: 100, duration: 'broken' }] }, { routes: [{ distanceMeters: 100, duration: '0s' }] },
    { routes: [{ distanceMeters: 100, duration: '86401s' }] },
  ]) {
    const client = createGoogleFoodRoutesClient({ apiKey: () => 'key', fetchImpl: async () => response(body) });
    await assert.rejects(client.getFoodDriveRoute(origin, destination, { forceRefresh: true }));
  }
});

test('Google HTTP errors, malformed JSON, missing API key and timeout/transport errors are surfaced as unavailable', async () => {
  const httpError = createGoogleFoodRoutesClient({ apiKey: () => 'key', fetchImpl: async () => response({ error: 'no route' }, 503) });
  await assert.rejects(httpError.getFoodDriveRoute(origin, destination, { forceRefresh: true }), error => error.code === 'FOOD_ROUTE_UNAVAILABLE');
  const timeout = createGoogleFoodRoutesClient({ apiKey: () => 'key', fetchImpl: async (_url, init) => { assert.ok(init.signal); const error = new Error('timeout'); error.name = 'AbortError'; throw error; } });
  await assert.rejects(timeout.getFoodDriveRoute(origin, destination, { forceRefresh: true }), error => error.code === 'FOOD_ROUTE_UNAVAILABLE');
  const noKey = createGoogleFoodRoutesClient({ apiKey: () => '', fetchImpl: async () => { throw new Error('must not be called'); } });
  await assert.rejects(noKey.getFoodDriveRoute(origin, destination), error => error.code === 'FOOD_ROUTE_UNAVAILABLE');
  const badJson = createGoogleFoodRoutesClient({ apiKey: () => 'key', fetchImpl: async () => new Response('not json', { status: 200 }) });
  await assert.rejects(badJson.getFoodDriveRoute(origin, destination, { forceRefresh: true }), error => error.code === 'FOOD_ROUTE_INVALID');
});

test('short route cache avoids duplicate calls, while forceRefresh always obtains fresh traffic-aware data', async () => {
  let calls = 0;
  const client = createGoogleFoodRoutesClient({ apiKey: () => 'key', fetchImpl: async () => { calls++; return response({ routes: [{ distanceMeters: 1000 + calls, duration: `${100 + calls}s` }] }); } });
  const first = await client.getFoodDriveRoute(origin, destination);
  const cached = await client.getFoodDriveRoute(origin, destination);
  assert.equal(calls, 1);
  assert.deepEqual(cached, first);
  const fresh = await client.getFoodDriveRoute(origin, destination, { forceRefresh: true });
  assert.equal(calls, 2);
  assert.equal(fresh.durationSeconds, 102);
});

test('a delayed older response cannot replace a newer route in the cache', async () => {
  let call = 0;
  let releaseOld;
  const oldResponse = new Promise(resolve => { releaseOld = resolve; });
  const client = createGoogleFoodRoutesClient({ apiKey: () => 'key', fetchImpl: async () => {
    call++;
    if (call === 1) return oldResponse;
    return response({ routes: [{ distanceMeters: 2222, duration: '222s' }] });
  } });
  const oldRequest = client.getFoodDriveRoute(origin, destination, { forceRefresh: true });
  const newRoute = await client.getFoodDriveRoute(origin, destination, { forceRefresh: true });
  releaseOld(response({ routes: [{ distanceMeters: 1111, duration: '111s' }] }));
  const oldRoute = await oldRequest;
  assert.equal(oldRoute.durationSeconds, 111);
  assert.equal(newRoute.durationSeconds, 222);
  const cached = await client.getFoodDriveRoute(origin, destination);
  assert.equal(cached.durationSeconds, 222);
});

test('simultaneous identical cold requests share one Google provider request', async () => {
  let calls = 0;
  let release;
  const delayed = new Promise(resolve => { release = resolve; });
  const client = createGoogleFoodRoutesClient({ apiKey: () => 'key', fetchImpl: async () => {
    calls += 1;
    await delayed;
    return response({ routes: [{ distanceMeters: 3210, duration: '90s' }] });
  } });
  const requests = Array.from({ length: 25 }, () => client.getFoodDriveRoute(origin, destination));
  await new Promise(resolve => setTimeout(resolve, 0));
  assert.equal(calls, 1);
  release();
  const routes = await Promise.all(requests);
  assert.ok(routes.every(route => route.distanceMeters === 3210));
  assert.equal(client.getMetrics().inFlightJoins, 24);
});

test('force-refresh bypasses the cache and preserves independent fresh-request semantics', async () => {
  let calls = 0;
  const client = createGoogleFoodRoutesClient({ apiKey: () => 'key', fetchImpl: async () => {
    calls += 1;
    return response({ routes: [{ distanceMeters: 4321 + calls, duration: `${100 + calls}s` }] });
  } });
  await client.getFoodDriveRoute(origin, destination);
  await Promise.all([
    client.getFoodDriveRoute(origin, destination, { forceRefresh: true }),
    client.getFoodDriveRoute(origin, destination, { forceRefresh: true }),
  ]);
  assert.equal(calls, 3);
  assert.equal(client.getMetrics().forceRefreshCount, 2);
});

test('expired cache entries trigger a new provider request', async () => {
  let currentTime = 1_000;
  let calls = 0;
  const client = createGoogleFoodRoutesClient({ apiKey: () => 'key', now: () => currentTime, fetchImpl: async () => {
    calls += 1;
    return response({ routes: [{ distanceMeters: 1000 + calls, duration: `${100 + calls}s` }] });
  } });
  const first = await client.getFoodDriveRoute(origin, destination);
  currentTime += 30_001;
  const second = await client.getFoodDriveRoute(origin, destination);
  assert.equal(calls, 2);
  assert.notDeepEqual(second, first);
});

test('failed Google responses are not cached and the next call retries the provider', async () => {
  let calls = 0;
  const client = createGoogleFoodRoutesClient({ apiKey: () => 'key', fetchImpl: async () => {
    calls += 1;
    return calls === 1
      ? response({ error: 'temporarily unavailable' }, 503)
      : response({ routes: [{ distanceMeters: 2222, duration: '222s' }] });
  } });
  await assert.rejects(client.getFoodDriveRoute(origin, destination));
  const recovered = await client.getFoodDriveRoute(origin, destination);
  assert.equal(calls, 2);
  assert.equal(recovered.distanceMeters, 2222);
});

test('process-wide provider concurrency cap applies across clients and distinct routes', async () => {
  const { GOOGLE_FOOD_ROUTE_MAX_CONCURRENCY } = await import('../services/googleFoodRoutesClient.ts');
  let active = 0;
  let maximum = 0;
  let calls = 0;
  const makeClient = () => createGoogleFoodRoutesClient({ apiKey: () => 'key', fetchImpl: async () => {
    calls += 1;
    active += 1;
    maximum = Math.max(maximum, active);
    await new Promise(resolve => setTimeout(resolve, 8));
    active -= 1;
    return response({ routes: [{ distanceMeters: 1000, duration: '60s' }] });
  } });
  const clients = [makeClient(), makeClient(), makeClient()];
  const tasks = Array.from({ length: 30 }, (_, index) => {
    const client = clients[index % clients.length];
    const from = { latitude: 22.3 + index / 100_000, longitude: 73.18 };
    const to = { latitude: 22.29, longitude: 73.20 + index / 100_000 };
    return client.getFoodDriveRoute(from, to, { forceRefresh: true });
  });
  await Promise.all(tasks);
  assert.equal(calls, 30);
  assert.ok(maximum <= GOOGLE_FOOD_ROUTE_MAX_CONCURRENCY, `observed ${maximum} concurrent provider calls`);
  assert.ok(maximum > 1, 'distinct routes should proceed concurrently');
});

test('identical Captain pickup routes share in-flight work, while changed coordinates or travel mode do not', async () => {
  let calls = 0;
  let release;
  const delayed = new Promise(resolve => { release = resolve; });
  const client = createGoogleFoodRoutesClient({ apiKey: () => 'key', fetchImpl: async (_url, init) => {
    calls += 1;
    const body = JSON.parse(init.body);
    await delayed;
    return response({ routes: [{ distanceMeters: body.travelMode === 'DRIVE' ? 1000 : 2000, duration: '60s' }] });
  } });
  const identical = [
    client.getCaptainPickupRoute(origin, destination, 'TWO_WHEELER'),
    client.getCaptainPickupRoute(origin, destination, 'TWO_WHEELER'),
  ];
  const changedCoordinate = client.getCaptainPickupRoute({ ...origin, latitude: origin.latitude + 0.001 }, destination, 'TWO_WHEELER');
  const changedMode = client.getCaptainPickupRoute(origin, destination, 'DRIVE');
  await new Promise(resolve => setTimeout(resolve, 0));
  assert.equal(calls, 3, 'only identical origin/destination/mode requests should be coalesced');
  release();
  const [first, second, moved, drive] = await Promise.all([...identical, changedCoordinate, changedMode]);
  assert.equal(first.distanceMeters, second.distanceMeters);
  assert.equal(moved.travelMode, 'TWO_WHEELER');
  assert.equal(drive.travelMode, 'DRIVE');
  assert.equal(client.getMetrics().inFlightJoins, 1);
});


test('ETA-only and ETA-plus-polyline route responses use distinct cache entries', async () => {
  let calls = 0;
  const fieldMasks = [];
  const client = createGoogleFoodRoutesClient({ apiKey: () => 'key', fetchImpl: async (_url, init) => {
    calls += 1;
    fieldMasks.push(init.headers['X-Goog-FieldMask']);
    const hasPolyline = fieldMasks.at(-1).includes('polyline.encodedPolyline');
    return response({ routes: [{ distanceMeters: 1200, duration: '70s', ...(hasPolyline ? { polyline: { encodedPolyline: '_p~iF~ps|U_ulLnnqC_mqNvxq`@' } } : {}) }] });
  } });
  const etaOnly = await client.getCaptainPickupRoute(origin, destination, 'TWO_WHEELER');
  const withDirection = await client.getCaptainPickupRoute(origin, destination, 'TWO_WHEELER', { includePolyline: true });
  const sameDirection = await client.getCaptainPickupRoute(origin, destination, 'TWO_WHEELER', { includePolyline: true });
  assert.equal(calls, 2);
  assert.equal(etaOnly.encodedPolyline, undefined);
  assert.equal(withDirection.encodedPolyline, '_p~iF~ps|U_ulLnnqC_mqNvxq`@');
  assert.deepEqual(sameDirection, withDirection);
  assert.equal(fieldMasks[0], 'routes.distanceMeters,routes.duration');
  assert.equal(fieldMasks[1], 'routes.distanceMeters,routes.duration,routes.polyline.encodedPolyline');
});

test('missing encoded polyline does not invalidate an otherwise valid road ETA', async () => {
  const client = createGoogleFoodRoutesClient({ apiKey: () => 'key', fetchImpl: async () => response({ routes: [{ distanceMeters: 1400, duration: '85s' }] }) });
  const route = await client.getCaptainPickupRoute(origin, destination, 'DRIVE', { includePolyline: true });
  assert.equal(route.distanceMeters, 1400);
  assert.equal(route.durationSeconds, 85);
  assert.equal(route.encodedPolyline, null);
});
