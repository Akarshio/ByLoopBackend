import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { decideFoodDeliveryDispatchTerminal } from '../lib/foodDeliveryDispatchTerminalPolicy.ts';

const source = (path) => readFile(new URL(path, import.meta.url), 'utf8');

test('Food Delivery uses the configured retry budget rather than a hard-coded threshold', () => {
  assert.equal(decideFoodDeliveryDispatchTerminal({ attempt: 16, maxAttempts: 16, routeFailures: 0, reason: 'NO_ELIGIBLE_CAPTAIN' }).terminal, false);
  assert.deepEqual(decideFoodDeliveryDispatchTerminal({ attempt: 17, maxAttempts: 16, routeFailures: 0, reason: 'NO_ELIGIBLE_CAPTAIN' }), {
    terminal: true, attempt: 17, maxAttempts: 16, terminalReason: 'NO_ELIGIBLE_CAPTAIN', infrastructureRetryRequired: false,
  });
});

test('Route dependency failures cannot be converted into a no-Captain terminal result', () => {
  const result = decideFoodDeliveryDispatchTerminal({ attempt: 99, maxAttempts: 16, routeFailures: 1, reason: 'OFFER_WAVE_EXHAUSTED' });
  assert.equal(result.terminal, false);
  assert.equal(result.terminalReason, null);
  assert.equal(result.infrastructureRetryRequired, true);
});

test('Offer exhaustion and capacity shortage remain distinct terminal reasons', () => {
  assert.equal(decideFoodDeliveryDispatchTerminal({ attempt: 17, maxAttempts: 16, routeFailures: 0, reason: 'OFFER_WAVE_EXHAUSTED' }).terminalReason, 'OFFER_WAVE_EXHAUSTED');
  assert.equal(decideFoodDeliveryDispatchTerminal({ attempt: 17, maxAttempts: 16, routeFailures: 0, reason: 'NO_ELIGIBLE_CAPTAIN' }).terminalReason, 'NO_ELIGIBLE_CAPTAIN');
});

test('Backend source exposes atomic Food Delivery terminal, admin audit, generation-aware reopen and customer state', async () => {
  const [dispatch, dispatchV2, model, admin, delivery, orders, worker] = await Promise.all([
    source('../services/dispatch.service.ts'),
    source('../services/captain-dispatch-v2.service.ts'),
    source('../models/index.ts'),
    source('../routes/admin.routes.ts'),
    source('../services/delivery.service.ts'),
    source('../routes/order.routes.ts'),
    source('../workers/durable.worker.ts'),
  ]);
  assert.match(dispatch, /finalizeLegacyFoodNoCaptain/);
  assert.match(dispatchV2, /FOOD_DELIVERY_NO_CAPTAIN_TERMINAL/);
  assert.match(dispatchV2, /deliveryAssignmentStatus: "NO_CAPTAIN"/);
  assert.match(dispatchV2, /dispatchEligibleAttemptCount/);
  assert.match(dispatch, /dispatchEligibleAttemptCount/);
  assert.match(dispatch, /stale_dispatch_generation/);
  assert.match(model, /dispatchTerminalReason/);
  assert.match(model, /"NO_CAPTAIN"/);
  assert.match(admin, /reopen-dispatch/);
  assert.match(admin, /FOOD_DELIVERY_DISPATCH_REOPENED/);
  assert.match(delivery, /deliveryAssignmentStatus = "SEARCHING_CAPTAIN"/);
  assert.match(delivery, /deliveryAssignmentStatus: "CAPTAIN_ASSIGNED"/);
  assert.match(worker, /dispatchGeneration/);
  assert.match(orders, /delivery\?\.status.*NO_CAPTAIN/);
});

test('Dispatch recovery never moves an existing search job ahead of an open offer expiry', async () => {
  const [legacy, v2] = await Promise.all([
    source('../services/dispatch.service.ts'),
    source('../services/captain-dispatch-v2.service.ts'),
  ]);
  assert.match(legacy, /new Date\(existing\.dueAt\)\.getTime\(\) < protectedDueAt\.getTime\(\)/);
  assert.match(v2, /new Date\(existing\.dueAt\)\.getTime\(\) < protectedDueAt\.getTime\(\)/);
  assert.doesNotMatch(legacy, /protectedDueAt\.getTime\(\) < new Date\(existing\.dueAt\)/);
  assert.doesNotMatch(v2, /new Date\(existing\.dueAt\)\.getTime\(\) > protectedDueAt\.getTime\(\)/);
});
