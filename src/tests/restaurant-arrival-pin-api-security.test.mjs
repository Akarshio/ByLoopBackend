import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { canDiscloseRestaurantArrivalPin } from '../lib/arrivalPinDisclosurePolicy.ts';

const backendRoot = new URL('../../', import.meta.url);
const read = path => readFile(new URL(path, backendRoot), 'utf8');
const eligible = { status: 'CAPTAIN_ARRIVING', captainId: 'captain-1', orderStatus: 'DELIVERY_JOB_CREATED' };

test('only a mapped Captain approaching the correct live order can disclose Restaurant Arrival PIN', () => {
  assert.equal(canDiscloseRestaurantArrivalPin(eligible), true);
  for (const input of [
    { ...eligible, captainId: null },
    { ...eligible, captainId: undefined },
    { ...eligible, status: 'CAPTAIN_ASSIGNED' },
    { ...eligible, orderStatus: 'READY' },
    { ...eligible, orderStatus: 'OUT_FOR_DELIVERY' },
    { ...eligible, status: 'ARRIVED_AT_RESTAURANT' },
    { ...eligible, orderStatus: 'CANCELLED' },
    { ...eligible, orderStatus: 'REJECTED' },
    { ...eligible, orderStatus: 'FAILED' },
    { ...eligible, orderStatus: 'DELIVERED' },
    { ...eligible, orderStatus: '' },
  ]) assert.equal(canDiscloseRestaurantArrivalPin(input), false);
});

test('a verified PIN can never be disclosed again after status correction or timer recovery', () => {
  for (const consumed of [
    { restaurantArrivalPinVerifiedAt: '2026-12-30T04:00:00Z' },
    { waitingStartedAt: '2026-12-30T04:00:00Z' },
    { arrivedAt: '2026-12-30T04:00:00Z' },
    { pickedUpAt: '2026-12-30T04:00:00Z' },
    { deliveredAt: '2026-12-30T04:00:00Z' },
    { cancelledAt: '2026-12-30T04:00:00Z' },
  ]) assert.equal(canDiscloseRestaurantArrivalPin({ ...eligible, ...consumed }), false);
});

test('both Restaurant detail endpoints gate decryption and scope requests to the authenticated outlet', async () => {
  const routes = await read('src/routes/order.routes.ts');
  const orderDetail = routes.slice(routes.indexOf('router.get("/restaurant/orders/:orderId"'), routes.indexOf('router.post("/restaurant/orders/:orderId/accept"'));
  const jobDetail = routes.slice(routes.indexOf('router.get("/restaurant/delivery-jobs/:jobId"'), routes.indexOf('router.post("/restaurant/delivery-jobs/:jobId/collection-confirm"'));
  assert.match(orderDetail, /requireRestaurantOutlet\(req, "viewOrders"\)/);
  assert.match(orderDetail, /outletId:\s*outlet\._id/);
  assert.match(orderDetail, /canDiscloseRestaurantArrivalPin\(/);
  assert.match(orderDetail, /\?\s*restaurantArrivalPinForStaff\(/);
  assert.match(jobDetail, /requireRestaurantOutlet\(req, "viewOrders"\)/);
  assert.match(jobDetail, /outletId:\s*outlet\._id/);
  assert.match(jobDetail, /FoodOrder\.findOne\(\{\s*_id:\s*job\.foodOrderId,\s*outletId:\s*outlet\._id,\s*paymentStatus:\s*"PAID"\s*\}\)/);
  assert.match(jobDetail, /canDiscloseRestaurantArrivalPin\(/);
  assert.match(jobDetail, /\?\s*restaurantArrivalPinForStaff\(/);
});

test('Restaurant order list does not select or decrypt Restaurant Arrival PIN fields', async () => {
  const routes = await read('src/routes/order.routes.ts');
  const list = routes.slice(routes.indexOf('router.get("/restaurant/orders"'), routes.indexOf('router.get("/restaurant/pending-order-alerts"'));
  assert.doesNotMatch(list, /restaurantArrivalPinForStaff|restaurantArrivalPinEncrypted|restaurantArrivalPinHash|restaurantArrivalPin\s*:/);
});

test('successful verification atomically persists a one-time verified timestamp with the waiting start', async () => {
  const service = await read('src/services/delivery.service.ts');
  assert.match(service, /restaurantArrivalPinVerifiedAt:\s*null/);
  assert.match(service, /job\.restaurantArrivalPinVerifiedAt\s*=\s*verifiedAt/);
  assert.match(service, /job\.waitingStartedAt\s*=\s*verifiedAt/);
});

test('encrypted PIN and hash are removed from Restaurant detail responses', async () => {
  const routes = await read('src/routes/order.routes.ts');
  assert.match(routes, /delete\s+\(deliveryForRestaurant as any\)\.restaurantArrivalPinEncrypted/);
  assert.match(routes, /delete response\.restaurantArrivalPinEncrypted;\s*delete response\.restaurantArrivalPinHash/);
  assert.doesNotMatch(routes, /console\.(?:log|error|warn)\([^\n]*restaurantArrivalPin/i);
});


test('one-time verification marker is persisted in the DeliveryJob schema but not exposed to Restaurant clients', async () => {
  const model = await read('src/models/index.ts');
  const routes = await read('src/routes/order.routes.ts');
  assert.match(model, /restaurantArrivalPinVerifiedAt:\s*\{\s*type:\s*Date,\s*default:\s*null\s*\}/);
  assert.match(routes, /delete\s+\(deliveryForRestaurant as any\)\.restaurantArrivalPinVerifiedAt/);
  assert.match(routes, /delete response\.restaurantArrivalPinVerifiedAt/);
});
