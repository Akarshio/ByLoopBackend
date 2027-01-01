import test from 'node:test';
import assert from 'node:assert/strict';
import { getFoodOrderSnapshotRouteCoordinates, refreshFoodOrderEta } from '../services/foodEtaRefresh.service.ts';

const savedOrder = {
  _id: 'food-order-1', orderStatus: 'ACCEPTED', paymentStatus: 'PAID', preparationTimeMinutes: 10,
  preparationConfirmedAt: new Date('2026-12-30T12:00:00.000Z'), preparationAcceptanceKey: 'accept-key-123',
  outletSnapshot: { latitude: 22.3001, longitude: 73.1801 },
  customerAddressSnapshot: { latitude: 22.3112, longitude: 73.1999 },
};

function makeRepository(initialStatus = 'ACCEPTED') {
  const state = { revision: 0, orderStatus: initialStatus, unavailable: false, savedEta: null, completed: [] };
  return {
    state,
    async begin({ orderId, acceptanceKey }) {
      assert.equal(orderId, 'food-order-1');
      if (acceptanceKey && acceptanceKey !== savedOrder.preparationAcceptanceKey) return null;
      if (!['ACCEPTED', 'PREPARING', 'READY', 'DELIVERY_JOB_CREATED', 'OUT_FOR_DELIVERY'].includes(state.orderStatus)) return null;
      state.revision += 1; state.unavailable = true;
      return { revision: state.revision };
    },
    async readCurrent({ revision }) {
      if (revision !== state.revision) return null;
      return { orderStatus: state.orderStatus, preparationTimeMinutes: 10, preparationConfirmedAt: savedOrder.preparationConfirmedAt };
    },
    async complete(input) {
      state.completed.push(input);
      if (input.revision !== state.revision || input.expectedStatus !== state.orderStatus || !['ACCEPTED', 'PREPARING', 'READY', 'DELIVERY_JOB_CREATED', 'OUT_FOR_DELIVERY'].includes(state.orderStatus)) return false;
      state.savedEta = input; state.unavailable = false; return true;
    },
    async markUnavailable(input) { if (input.revision === state.revision) state.unavailable = true; },
  };
}

test('existing order routing uses immutable outlet and delivery-address snapshot coordinates, not changed live outlet coordinates', () => {
  const currentOutletAfterMove = { latitude: 23.0000, longitude: 72.5000 };
  const { origin, destination } = getFoodOrderSnapshotRouteCoordinates(savedOrder);
  assert.deepEqual(origin, savedOrder.outletSnapshot);
  assert.deepEqual(destination, savedOrder.customerAddressSnapshot);
  assert.notDeepEqual(origin, currentOutletAfterMove);
  assert.deepEqual(savedOrder.outletSnapshot, { latitude: 22.3001, longitude: 73.1801 });
});

test('acceptance refresh requests fresh traffic-aware route and computes remaining prep plus fresh duration plus one 180-second buffer', async () => {
  const repository = makeRepository('ACCEPTED');
  const { origin, destination } = getFoodOrderSnapshotRouteCoordinates(savedOrder);
  const fixedNow = new Date('2026-12-30T12:08:00.000Z');
  let request;
  const result = await refreshFoodOrderEta({
    orderId: 'food-order-1', origin, destination, acceptanceKey: 'accept-key-123', repository,
    now: () => fixedNow,
    routeProvider: async (actualOrigin, actualDestination, options) => {
      request = { actualOrigin, actualDestination, options };
      return { distanceMeters: 9876, durationSeconds: 900, travelMode: 'DRIVE', routingPreference: 'TRAFFIC_AWARE' };
    },
  });
  assert.deepEqual(request.actualOrigin, savedOrder.outletSnapshot);
  assert.deepEqual(request.actualDestination, savedOrder.customerAddressSnapshot);
  assert.deepEqual(request.options, { forceRefresh: true });
  assert.equal(result.available, true);
  assert.equal(result.remainingPreparationSeconds, 120);
  assert.equal(result.totalSeconds, 120 + 900 + 180);
  assert.equal(result.bufferSeconds, 180);
  assert.equal(repository.state.savedEta.distanceMeters, 9876);
  assert.equal(repository.state.savedEta.durationSeconds, 900);
  assert.equal(repository.state.unavailable, false);
  // The ETA writer only stores ETA measurement fields; checkout distance/charges aren't part of its write contract.
  assert.equal('foodRouteDistanceMeters' in repository.state.savedEta, false);
  assert.equal('rangeUnlockFeePaise' in repository.state.savedEta, false);
});

test('DELIVERY_JOB_CREATED is ready: zero remaining preparation and no restarted countdown', async () => {
  const repository = makeRepository('DELIVERY_JOB_CREATED');
  const result = await refreshFoodOrderEta({
    orderId: 'food-order-1', ...getFoodOrderSnapshotRouteCoordinates(savedOrder), repository,
    now: () => new Date('2026-12-30T12:15:00.000Z'),
    routeProvider: async () => ({ distanceMeters: 3000, durationSeconds: 240, travelMode: 'DRIVE', routingPreference: 'TRAFFIC_AWARE' }),
  });
  assert.equal(result.available, true);
  assert.equal(result.remainingPreparationSeconds, 0);
  assert.equal(result.totalSeconds, 240 + 180);
});

test('route timeout leaves accepted order and selected preparation untouched and marks ETA retryable', async () => {
  const repository = makeRepository('ACCEPTED');
  const result = await refreshFoodOrderEta({
    orderId: 'food-order-1', ...getFoodOrderSnapshotRouteCoordinates(savedOrder), repository,
    routeProvider: async () => { throw new Error('Google timeout'); },
  });
  assert.deepEqual(result, { available: false, retryable: true });
  assert.equal(repository.state.orderStatus, 'ACCEPTED');
  assert.equal(repository.state.unavailable, true);
  assert.equal(repository.state.savedEta, null);
});

test('a slow old ETA route response cannot overwrite a newer refresh', async () => {
  const repository = makeRepository('ACCEPTED');
  let resolveFirst;
  let call = 0;
  const delayedFirst = new Promise(resolve => { resolveFirst = resolve; });
  const provider = async () => {
    call++;
    if (call === 1) return delayedFirst;
    return { distanceMeters: 2000, durationSeconds: 200, travelMode: 'DRIVE', routingPreference: 'TRAFFIC_AWARE' };
  };
  const args = { orderId: 'food-order-1', ...getFoodOrderSnapshotRouteCoordinates(savedOrder), repository, routeProvider: provider };
  const oldRequest = refreshFoodOrderEta(args);
  const newRequest = await refreshFoodOrderEta(args);
  assert.equal(newRequest.available, true);
  resolveFirst({ distanceMeters: 1000, durationSeconds: 100, travelMode: 'DRIVE', routingPreference: 'TRAFFIC_AWARE' });
  const oldResult = await oldRequest;
  assert.deepEqual(oldResult, { available: false, retryable: true, stale: true });
  assert.equal(repository.state.savedEta.durationSeconds, 200);
});

test('a delivery-state transition racing ETA persistence cannot write a preparation-based stale estimate', async () => {
  const repository = makeRepository('PREPARING');
  const originalComplete = repository.complete;
  repository.complete = async input => {
    repository.state.orderStatus = 'READY';
    return originalComplete(input);
  };
  const result = await refreshFoodOrderEta({
    orderId: 'food-order-1', ...getFoodOrderSnapshotRouteCoordinates(savedOrder), repository,
    now: () => new Date('2026-12-30T12:01:00.000Z'),
    routeProvider: async () => ({ distanceMeters: 3000, durationSeconds: 240, travelMode: 'DRIVE', routingPreference: 'TRAFFIC_AWARE' }),
  });
  assert.deepEqual(result, { available: false, retryable: true, stale: true });
  assert.equal(repository.state.savedEta, null);
  assert.equal(repository.state.orderStatus, 'READY');
});

test('missing historical snapshot coordinates fail without a live outlet or straight-line fallback', () => {
  assert.throws(() => getFoodOrderSnapshotRouteCoordinates({ ...savedOrder, outletSnapshot: { latitude: null, longitude: null } }), error => error.code === 'FOOD_ROUTE_SNAPSHOT_UNAVAILABLE');
  assert.throws(() => getFoodOrderSnapshotRouteCoordinates({ ...savedOrder, customerAddressSnapshot: undefined }), error => error.code === 'FOOD_ROUTE_SNAPSHOT_UNAVAILABLE');
});
