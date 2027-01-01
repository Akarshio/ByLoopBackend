import { createHash } from 'node:crypto';

export const MANUAL_REFUNDABLE_ORDER_STATUSES = new Set([
  'DELIVERED', 'COMPLETED', 'CANCELLED', 'REJECTED', 'FAILED',
]);

export const MANUAL_REFUNDABLE_PAYMENT_STATUSES = new Set([
  'CAPTURED', 'REFUND_PENDING', 'PARTIALLY_REFUNDED',
]);

export const MANUAL_REFUND_PENDING_STATUSES = ['REQUESTED', 'UNDER_REVIEW', 'APPROVED'] as const;

export function isManualRestaurantRefundEligible(input: {
  orderStatus?: string | null;
  orderPaymentStatus?: string | null;
  paymentStatus?: string | null;
  gatewayPaymentId?: string | null;
  ownerType?: string | null;
  ownerIdMatches?: boolean;
  refundStatus?: string | null;
  refundMethod?: string | null;
  refundHasGatewayId?: boolean;
}): boolean {
  return MANUAL_REFUNDABLE_ORDER_STATUSES.has(String(input.orderStatus ?? ''))
    && ['PAID', 'PARTIALLY_REFUNDED'].includes(String(input.orderPaymentStatus ?? ''))
    && MANUAL_REFUNDABLE_PAYMENT_STATUSES.has(String(input.paymentStatus ?? ''))
    && Boolean(input.gatewayPaymentId)
    && input.ownerType === 'FOOD_ORDER'
    && input.ownerIdMatches === true
    && MANUAL_REFUND_PENDING_STATUSES.includes(input.refundStatus as typeof MANUAL_REFUND_PENDING_STATUSES[number])
    // Only explicitly classified manual requests may use Restaurant confirmation.
    // Legacy null-method rows remain exclusively eligible for gateway reconciliation.
    && input.refundMethod === 'MANUAL_RESTAURANT'
    && input.refundHasGatewayId !== true;
}

export function validateManualRefundAmount(input: { requestedPaise: number; actualPaise: number; remainingCapturedPaise: number }): boolean {
  return Number.isSafeInteger(input.actualPaise)
    && input.actualPaise > 0
    && Number.isSafeInteger(input.requestedPaise)
    && input.actualPaise === input.requestedPaise
    && input.actualPaise <= input.remainingCapturedPaise;
}

export function manualRefundFingerprint(amountPaise: number, externalReference?: string | null): string {
  return `${amountPaise}:${String(externalReference ?? '').trim()}`;
}

/** Payment.status remains gateway-specific; manually confirmed external transfers are excluded. */
export function getGatewayPaymentStatusAfterRefund(input: { capturedAmountPaise: number; gatewayRefundedPaise: number; pendingGatewayRefundCount: number }): 'REFUND_PENDING' | 'REFUNDED' | 'PARTIALLY_REFUNDED' | 'CAPTURED' {
  if (input.pendingGatewayRefundCount > 0) return 'REFUND_PENDING';
  if (input.gatewayRefundedPaise >= input.capturedAmountPaise) return 'REFUNDED';
  if (input.gatewayRefundedPaise > 0) return 'PARTIALLY_REFUNDED';
  return 'CAPTURED';
}


export function getRemainingRefundablePaise(input: { capturedAmountPaise: number; completedRefundPaise: number; reservedRefundPaise: number }): number {
  if (![input.capturedAmountPaise, input.completedRefundPaise, input.reservedRefundPaise].every(Number.isSafeInteger)) return 0;
  return Math.max(0, input.capturedAmountPaise - input.completedRefundPaise - input.reservedRefundPaise);
}


export function isSameManualRefundIdempotentReplay(prior: { orderId?: unknown; _id?: unknown; manualRefundConfirmationFingerprint?: string | null } | null | undefined, input: { orderId: string; refundId: string; fingerprint: string }): boolean {
  return Boolean(prior)
    && String(prior?.orderId ?? '') === input.orderId
    && String(prior?._id ?? '') === input.refundId
    && prior?.manualRefundConfirmationFingerprint === input.fingerprint;
}


export type CustomerRefundRequestType = 'FULL' | 'PARTIAL';

/**
 * Machine-readable assurance for customer refund errors thrown before any
 * refund document or Payment.refundReservedPaise mutation can commit.
 * Customer clients may discard only the failed local idempotency attempt
 * when every field in this outcome is present and has the exact value below.
 */
export function customerRefundRejectedBeforeCreateOutcome() {
  return {
    operation: 'CUSTOMER_REFUND_REQUEST' as const,
    outcome: 'REJECTED_BEFORE_CREATE' as const,
    retryable: false as const,
    requestCreated: false as const,
    reservationCreated: false as const,
    financialStateChanged: false as const,
  };
}

/**
 * A key conflict means the key is already claimed. The current changed
 * payload was not created, but the key must not be discarded automatically:
 * it may belong to an earlier successfully reserved request.
 */
export function customerRefundIdempotencyConflictOutcome(input?: {
  existingRequest?: { refundId: string; amountPaise: number; status: string; reason: string; createdAt?: unknown };
}) {
  return {
    operation: 'CUSTOMER_REFUND_REQUEST' as const,
    outcome: 'IDEMPOTENCY_KEY_CONFLICT' as const,
    retryable: false as const,
    safeToClearKey: false as const,
    keyAlreadyClaimed: true as const,
    ...(input?.existingRequest ? { existingRequest: input.existingRequest } : {}),
  };
}

export function normalizeCustomerRefundReason(reason: string): string {
  return String(reason ?? '').normalize('NFKC').trim().replace(/\s+/g, ' ');
}

export function buildCustomerRefundRequestFingerprint(input: {
  customerId: string;
  orderId: string;
  amountPaise: number;
  requestType: CustomerRefundRequestType;
  reason: string;
}): string {
  const normalized = {
    customerId: String(input.customerId),
    orderId: String(input.orderId),
    amountPaise: Number(input.amountPaise),
    requestType: input.requestType,
    reason: normalizeCustomerRefundReason(input.reason),
  };
  return createHash('sha256').update(JSON.stringify(normalized)).digest('hex');
}

/** A replay is accepted only when the original logical request can be proven identical. */
export function isSameCustomerRefundRequestReplay(
  prior: { customerId?: unknown; orderId?: unknown; amountPaise?: unknown; reason?: string; requestType?: string | null; requestFingerprint?: string | null } | null | undefined,
  input: { customerId: string; orderId: string; amountPaise?: number; requestType: CustomerRefundRequestType; reason: string },
): boolean {
  if (!prior || String(prior.customerId ?? '') !== input.customerId || String(prior.orderId ?? '') !== input.orderId) return false;
  if (prior.requestType !== input.requestType || !prior.requestFingerprint) return false;
  const storedAmount = Number(prior.amountPaise);
  if (!Number.isSafeInteger(storedAmount) || storedAmount <= 0) return false;
  if (input.requestType === 'PARTIAL' && storedAmount !== input.amountPaise) return false;
  if (input.requestType === 'FULL' && input.amountPaise !== undefined) return false;
  const expected = buildCustomerRefundRequestFingerprint({
    customerId: input.customerId, orderId: input.orderId, amountPaise: storedAmount,
    requestType: input.requestType, reason: input.reason,
  });
  return prior.requestFingerprint === expected && normalizeCustomerRefundReason(prior.reason ?? '') === normalizeCustomerRefundReason(input.reason);
}
