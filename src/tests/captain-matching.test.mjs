import test from 'node:test';
import assert from 'node:assert/strict';
import { hungarianAssignment, calculateCaptainDispatchCost, scoreAndAssignCaptainBatch, dispatchTravelModeForJobType } from '../services/captain-matching.service.ts';

test('Hungarian algorithm assigns a rectangular matrix deterministically', () => {
  assert.deepEqual(hungarianAssignment([[4, 1, 3], [2, 0, 5]]), [
    { jobIndex: 0, captainIndex: 1 }, { jobIndex: 1, captainIndex: 0 },
  ]);
});
test('more jobs than captains leaves jobs unassigned without double assignment', () => {
  const result = hungarianAssignment([[1], [2], [3]]);
  assert.equal(result.filter(Boolean).length, 1);
  assert.equal(new Set(result.filter(Boolean).map((x) => x.captainIndex)).size, 1);
});
test('more captains than jobs uses the lowest cost distinct captains', () => {
  assert.deepEqual(hungarianAssignment([[8, 2, 3]]), [{ jobIndex: 0, captainIndex: 1 }]);
});
test('impossible edges are left unassigned', () => {
  assert.deepEqual(hungarianAssignment([[Infinity, NaN], [Infinity, 7]]), [null, { jobIndex: 1, captainIndex: 1 }]);
});
test('empty input and no-captain inputs are safe', () => {
  assert.deepEqual(hungarianAssignment([]), []);
  assert.deepEqual(hungarianAssignment([[], []]), [null, null]);
});
test('ETA is dominant and missing history receives neutral prior', () => {
  const neutral = calculateCaptainDispatchCost(120, { acceptedOffers: 0, explicitDeclines: 0, avoidableCaptainCancellations: 0, lastIdleStartedAt: null }, new Date('2026-01-01T00:00:00Z'));
  const fairer = calculateCaptainDispatchCost(120, { acceptedOffers: 5, explicitDeclines: 1, avoidableCaptainCancellations: 0, lastIdleStartedAt: '2025-12-31T22:00:00Z' }, new Date('2026-01-01T00:00:00Z'));
  assert.ok(fairer < neutral);
  assert.ok(calculateCaptainDispatchCost(180) > fairer);
});
test('idle fairness uses the actual available-since marker and missing marker is neutral', () => {
  const now = new Date('2026-01-01T02:00:00Z');
  const missing = calculateCaptainDispatchCost(120, { acceptedOffers: 0, explicitDeclines: 0, avoidableCaptainCancellations: 0, lastIdleStartedAt: null }, now);
  const justBecameIdle = calculateCaptainDispatchCost(120, { acceptedOffers: 0, explicitDeclines: 0, avoidableCaptainCancellations: 0, lastIdleStartedAt: '2026-01-01T01:59:00Z' }, now);
  const idleLonger = calculateCaptainDispatchCost(120, { acceptedOffers: 0, explicitDeclines: 0, avoidableCaptainCancellations: 0, lastIdleStartedAt: '2026-01-01T00:00:00Z' }, now);
  assert.equal(missing, 120);
  assert.ok(idleLonger < justBecameIdle);
  assert.ok(justBecameIdle < missing);
});
test('batch matching assigns a Captain at most once', () => {
  const result = scoreAndAssignCaptainBatch({
    jobs: [{ id: 'a' }, { id: 'b' }],
    captains: [{ id: 'c1' }, { id: 'c2' }],
    roadEtaSeconds: [[10, 20], [11, 100]],
  });
  assert.deepEqual(result, [{ jobId: 'a', captainId: 'c2' }, { jobId: 'b', captainId: 'c1' }]);
  assert.equal(new Set(result.filter(Boolean).map((x) => x.captainId)).size, 2);
});

test('matching weights are configurable but clamped to keep ETA dominant', () => {
  const signals = { acceptedOffers: 20, explicitDeclines: 20, avoidableCaptainCancellations: 20, lastIdleStartedAt: '2025-01-01T00:00:00Z' };
  const defaultCost = calculateCaptainDispatchCost(100, signals, new Date('2026-01-01T00:00:00Z'));
  const adjusted = calculateCaptainDispatchCost(100, signals, new Date('2026-01-01T00:00:00Z'), { etaWeight: 0.1, idleFairnessWeight: 10, idleFairnessCapSeconds: 999, acceptancePenaltyCapSeconds: 99, cancellationPenaltyCapSeconds: 99, minimumAcceptanceSamples: 1 });
  assert.ok(adjusted >= 85);
  assert.equal(adjusted, defaultCost); // Out-of-range configuration is clamped to the documented defaults.
  assert.ok(calculateCaptainDispatchCost(120) > calculateCaptainDispatchCost(100, signals, new Date('2026-01-01T00:00:00Z'), { etaWeight: 0.5 }));
});


test('dispatch route mode remains service-specific for every batch job', () => {
  assert.equal(dispatchTravelModeForJobType('FOOD_DELIVERY'), 'DRIVE');
  assert.equal(dispatchTravelModeForJobType('BIKE_RIDE'), 'TWO_WHEELER');
});
