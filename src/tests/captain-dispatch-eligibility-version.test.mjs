import test from 'node:test';
import assert from 'node:assert/strict';
import {
  shouldIncrementCaptainDispatchEligibilityVersion,
  withCaptainDispatchEligibilityVersionIncrement,
} from '../lib/captainDispatchEligibilityVersion.ts';

test('availability and active-job writes increment authoritative lifecycle generation atomically', () => {
  const update = { $set: { isAvailable: false, activeJobId: 'ride-1' }, $unset: { dispatchReservation: 1 } };
  const next = withCaptainDispatchEligibilityVersionIncrement(update);
  assert.deepEqual(next.$set, update.$set);
  assert.deepEqual(next.$unset, update.$unset);
  assert.deepEqual(next.$inc, { dispatchEligibilityVersion: 1 });
});

test('reservation create/release and suspension/reactivation paths are recognized', () => {
  for (const path of ['dispatchReservation', 'dispatchReservation.offerId', 'status', 'isAvailable', 'activeJobId']) {
    assert.equal(shouldIncrementCaptainDispatchEligibilityVersion([path]), true, path);
    const update = withCaptainDispatchEligibilityVersionIncrement({ $set: { [path]: null } });
    assert.equal(update.$inc.dispatchEligibilityVersion, 1, path);
  }
});

test('unrelated Captain profile/location updates do not change dispatch eligibility generation', () => {
  const update = { $set: { location: { type: 'Point', coordinates: [72.5, 23.1] }, name: 'Captain' } };
  assert.equal(withCaptainDispatchEligibilityVersionIncrement(update), update);
  assert.equal(shouldIncrementCaptainDispatchEligibilityVersion(['location', 'locationUpdatedAt', 'vehicleType']), false);
});

test('replacement-style eligibility updates are converted to an atomic $set plus $inc', () => {
  const next = withCaptainDispatchEligibilityVersionIncrement({ isAvailable: true, activeJobId: null });
  assert.deepEqual(next.$set, { isAvailable: true, activeJobId: null });
  assert.deepEqual(next.$inc, { dispatchEligibilityVersion: 1 });
  assert.equal('isAvailable' in next, false);
});
