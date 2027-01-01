import test from 'node:test';
import assert from 'node:assert/strict';
import { resolveCaptainOfferReconciliation } from '../services/captain-offer-reconciliation.core.ts';

const base = {
  jobExists: true,
  captainId: 'captain-a',
  jobStatus: 'SEARCHING_CAPTAIN',
  offerStatus: 'VIEWED',
  expiresAt: '2027-01-01T00:00:00.000Z',
  nowMs: Date.parse('2026-12-31T00:00:00.000Z'),
};

test('reconciliation confirms acceptance only when the authenticated Captain owns the job', () => {
  assert.equal(resolveCaptainOfferReconciliation({ ...base, jobStatus: 'ASSIGNED', assignedCaptainId: 'captain-a' }), 'ACCEPTED');
});

test('reconciliation distinguishes assignment to another Captain without exposing ownership details', () => {
  assert.equal(resolveCaptainOfferReconciliation({ ...base, jobStatus: 'ASSIGNED', assignedCaptainId: 'captain-b' }), 'ASSIGNED_ELSEWHERE');
});

test('expired unassigned offer is reported as expired', () => {
  assert.equal(resolveCaptainOfferReconciliation({ ...base, expiresAt: '2026-12-30T00:00:00.000Z' }), 'EXPIRED_UNASSIGNED');
});

test('fresh unassigned offer remains retryable', () => {
  assert.equal(resolveCaptainOfferReconciliation(base), 'OFFER_AVAILABLE');
});

test('missing job and non-searching unassigned job are unavailable', () => {
  assert.equal(resolveCaptainOfferReconciliation({ ...base, jobExists: false }), 'UNAVAILABLE');
  assert.equal(resolveCaptainOfferReconciliation({ ...base, jobStatus: 'CANCELLED' }), 'UNAVAILABLE');
});
