import test from 'node:test';
import assert from 'node:assert/strict';
import {
  isManualRestaurantRefundEligible,
  validateManualRefundAmount,
  manualRefundFingerprint,
  getGatewayPaymentStatusAfterRefund,
  getRemainingRefundablePaise,
  isSameManualRefundIdempotentReplay,
} from '../lib/manualRestaurantRefundPolicy.ts';

const eligible = {
  orderStatus: 'CANCELLED', orderPaymentStatus: 'PAID', paymentStatus: 'CAPTURED',
  gatewayPaymentId: 'pay_captured', ownerType: 'FOOD_ORDER', ownerIdMatches: true,
  refundStatus: 'REQUESTED', refundMethod: 'MANUAL_RESTAURANT', refundHasGatewayId: false,
};

test('eligible Restaurant can manually complete a pending captured Food Order refund without Admin approval', () => {
  assert.equal(isManualRestaurantRefundEligible(eligible), true);
});

test('manual refund eligibility rejects wrong owner, wrong payment, live orders and gateway-in-progress requests', () => {
  for (const patch of [
    { ownerIdMatches: false }, { ownerType: 'RIDE' }, { gatewayPaymentId: null },
    { paymentStatus: 'FAILED' }, { orderPaymentStatus: 'FAILED' }, { orderStatus: 'PREPARING' },
    { refundStatus: 'REFUNDED' }, { refundStatus: 'REFUND_PROCESSING' },
    { refundMethod: 'GATEWAY' }, { refundMethod: null }, { refundMethod: undefined }, { refundHasGatewayId: true },
  ]) assert.equal(isManualRestaurantRefundEligible({ ...eligible, ...patch }), false, JSON.stringify(patch));
});

test('manual confirmation accepts only the exact requested amount in integer paise within remaining captured balance', () => {
  assert.equal(validateManualRefundAmount({ requestedPaise: 50000, actualPaise: 50000, remainingCapturedPaise: 50000 }), true);
  assert.equal(validateManualRefundAmount({ requestedPaise: 50000, actualPaise: 49999, remainingCapturedPaise: 50000 }), false);
  assert.equal(validateManualRefundAmount({ requestedPaise: 50000, actualPaise: 50001, remainingCapturedPaise: 50000 }), false);
  assert.equal(validateManualRefundAmount({ requestedPaise: 50000, actualPaise: 50000, remainingCapturedPaise: 49999 }), false);
  assert.equal(validateManualRefundAmount({ requestedPaise: 50000, actualPaise: 500.5, remainingCapturedPaise: 50000 }), false);
});

test('manual idempotency fingerprint binds the exact amount and optional external transfer reference', () => {
  assert.equal(manualRefundFingerprint(50000, 'UPI123'), manualRefundFingerprint(50000, ' UPI123 '));
  assert.notEqual(manualRefundFingerprint(50000, 'UPI123'), manualRefundFingerprint(50000, 'UPI124'));
  assert.notEqual(manualRefundFingerprint(50000), manualRefundFingerprint(49900));
});


test('gateway Payment.status ignores Restaurant manual refunds and changes only for gateway refund records', () => {
  // A manual refund contributes to the Refund history but not the gateway-refunded total.
  assert.equal(getGatewayPaymentStatusAfterRefund({ capturedAmountPaise: 100000, gatewayRefundedPaise: 0, pendingGatewayRefundCount: 0 }), 'CAPTURED');
  assert.equal(getGatewayPaymentStatusAfterRefund({ capturedAmountPaise: 100000, gatewayRefundedPaise: 30000, pendingGatewayRefundCount: 0 }), 'PARTIALLY_REFUNDED');
  assert.equal(getGatewayPaymentStatusAfterRefund({ capturedAmountPaise: 100000, gatewayRefundedPaise: 100000, pendingGatewayRefundCount: 0 }), 'REFUNDED');
  assert.equal(getGatewayPaymentStatusAfterRefund({ capturedAmountPaise: 100000, gatewayRefundedPaise: 30000, pendingGatewayRefundCount: 1 }), 'REFUND_PENDING');
});


test('remaining refundable balance subtracts both completed refunds and outstanding reservations in paise', () => {
  assert.equal(getRemainingRefundablePaise({ capturedAmountPaise: 100000, completedRefundPaise: 25000, reservedRefundPaise: 15000 }), 60000);
  assert.equal(getRemainingRefundablePaise({ capturedAmountPaise: 100000, completedRefundPaise: 100000, reservedRefundPaise: 0 }), 0);
  assert.equal(getRemainingRefundablePaise({ capturedAmountPaise: 100000, completedRefundPaise: 90000, reservedRefundPaise: 20000 }), 0);
  assert.equal(getRemainingRefundablePaise({ capturedAmountPaise: 100000, completedRefundPaise: 1.5, reservedRefundPaise: 0 }), 0);
});


test('manual confirmation idempotency accepts an identical replay and rejects changed or cross-order requests', () => {
  const prior = { _id: 'refund-1', orderId: 'order-1', manualRefundConfirmationFingerprint: 'fingerprint-1' };
  assert.equal(isSameManualRefundIdempotentReplay(prior, { orderId: 'order-1', refundId: 'refund-1', fingerprint: 'fingerprint-1' }), true);
  assert.equal(isSameManualRefundIdempotentReplay(prior, { orderId: 'order-1', refundId: 'refund-1', fingerprint: 'changed' }), false);
  assert.equal(isSameManualRefundIdempotentReplay(prior, { orderId: 'order-2', refundId: 'refund-1', fingerprint: 'fingerprint-1' }), false);
  assert.equal(isSameManualRefundIdempotentReplay(null, { orderId: 'order-1', refundId: 'refund-1', fingerprint: 'fingerprint-1' }), false);
});
