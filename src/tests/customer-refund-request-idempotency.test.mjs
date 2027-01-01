import test from 'node:test';
import assert from 'node:assert/strict';
import {
  normalizeCustomerRefundReason,
  buildCustomerRefundRequestFingerprint,
  isSameCustomerRefundRequestReplay,
  customerRefundRejectedBeforeCreateOutcome,
  customerRefundIdempotencyConflictOutcome,
} from '../lib/manualRestaurantRefundPolicy.ts';

const input = { customerId: 'customer-1', orderId: 'order-1', amountPaise: 25000, requestType: 'PARTIAL', reason: 'Missing item' };
const prior = {
  customerId: input.customerId, orderId: input.orderId, amountPaise: input.amountPaise,
  requestType: input.requestType, reason: input.reason,
  requestFingerprint: buildCustomerRefundRequestFingerprint(input),
};

test('refund reason is normalized before fingerprinting', () => {
  assert.equal(normalizeCustomerRefundReason('  Missing\n  item  '), 'Missing item');
  assert.equal(
    buildCustomerRefundRequestFingerprint({ ...input, reason: ' Missing   item ' }),
    prior.requestFingerprint,
  );
});

test('same idempotency key and same normalized partial request safely replays the original refund', () => {
  assert.equal(isSameCustomerRefundRequestReplay(prior, { ...input, reason: ' Missing   item ' }), true);
});

test('same key with changed amount, reason, customer, order or request type is rejected', () => {
  for (const patch of [
    { amountPaise: 25001 }, { reason: 'Wrong item' }, { customerId: 'customer-2' },
    { orderId: 'order-2' }, { requestType: 'FULL', amountPaise: undefined },
  ]) assert.equal(isSameCustomerRefundRequestReplay(prior, { ...input, ...patch }), false, JSON.stringify(patch));
});

test('full refund retry binds the server-resolved amount and replays even after remaining balance has changed', () => {
  const fullInput = { customerId: 'customer-1', orderId: 'order-1', requestType: 'FULL', reason: 'Order cancelled' };
  const fullPrior = {
    customerId: fullInput.customerId, orderId: fullInput.orderId, amountPaise: 75000,
    requestType: 'FULL', reason: fullInput.reason,
    requestFingerprint: buildCustomerRefundRequestFingerprint({ ...fullInput, amountPaise: 75000 }),
  };
  assert.equal(isSameCustomerRefundRequestReplay(fullPrior, fullInput), true);
});

test('legacy records without a request fingerprint are not guessed to be identical retries', () => {
  assert.equal(isSameCustomerRefundRequestReplay({ ...prior, requestFingerprint: null, requestType: null }, input), false);
});

test('definitive pre-creation validation outcome guarantees no record, reservation or financial transition', () => {
  assert.deepEqual(customerRefundRejectedBeforeCreateOutcome(), {
    operation: 'CUSTOMER_REFUND_REQUEST', outcome: 'REJECTED_BEFORE_CREATE',
    retryable: false, requestCreated: false, reservationCreated: false, financialStateChanged: false,
  });
});

test('idempotency key conflict explicitly prevents automatic key clearing', () => {
  const conflict = customerRefundIdempotencyConflictOutcome({
    existingRequest: { refundId: 'refund-1', amountPaise: 25000, status: 'REQUESTED', reason: 'Missing item' },
  });
  assert.equal(conflict.operation, 'CUSTOMER_REFUND_REQUEST');
  assert.equal(conflict.outcome, 'IDEMPOTENCY_KEY_CONFLICT');
  assert.equal(conflict.safeToClearKey, false);
  assert.equal(conflict.keyAlreadyClaimed, true);
  assert.equal(conflict.existingRequest.refundId, 'refund-1');
});

test('idempotency conflict does not expose a foreign refund record', () => {
  const conflict = customerRefundIdempotencyConflictOutcome();
  assert.equal(conflict.safeToClearKey, false);
  assert.equal(Object.hasOwn(conflict, 'existingRequest'), false);
});

test('fingerprint binds customer, order, integer paise, request type and normalized reason', () => {
  const fingerprint = buildCustomerRefundRequestFingerprint(input);
  for (const patch of [
    { customerId: 'customer-2' }, { orderId: 'order-2' }, { amountPaise: 25001 },
    { requestType: 'FULL' }, { reason: 'Wrong item' },
  ]) assert.notEqual(buildCustomerRefundRequestFingerprint({ ...input, ...patch }), fingerprint);
});
