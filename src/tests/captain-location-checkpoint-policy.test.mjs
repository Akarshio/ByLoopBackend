import test from 'node:test';
import assert from 'node:assert/strict';
import {
  decideCaptainLocationCheckpoint,
  distanceBetweenCoordinatesMeters,
  recordCaptainLocationUpdateReceived,
  recordCaptainLocationUpdateValidated,
  getCaptainLocationOptimizationMetrics,
} from '../services/captain-location-checkpoint-policy.ts';

const base = {
  mode: 'active', dispatchEligible: true, redisAvailable: true, nowMs: 1_000_000,
  lastCheckpointAtMs: 940_000, lastCheckpointLongitude: 72.5, lastCheckpointLatitude: 23.1,
  longitude: 72.5002, latitude: 23.1,
  normalIntervalMs: 60_000, outageIntervalMs: 15_000, movementThresholdMeters: 250,
};

test('normal Redis operation skips stationary/sub-threshold pings before the time checkpoint', () => {
  const result = decideCaptainLocationCheckpoint({...base, nowMs: 970_000});
  assert.equal(result.shouldPersist, false);
  assert.equal(result.reason, 'SKIP');
});

test('stationary Captain receives a periodic time-based MongoDB checkpoint', () => {
  const result = decideCaptainLocationCheckpoint({...base, nowMs: 1_000_001, longitude: 72.5});
  assert.equal(result.shouldPersist, true);
  assert.equal(result.reason, 'TIME_INTERVAL');
  assert.equal(result.distanceFromCheckpointMeters, 0);
});

test('meaningful movement triggers a distance-based checkpoint before the time interval', () => {
  const result = decideCaptainLocationCheckpoint({...base, nowMs: 950_000, longitude: 72.503});
  assert.equal(result.shouldPersist, true);
  assert.equal(result.reason, 'DISTANCE_THRESHOLD');
  assert.ok(result.distanceFromCheckpointMeters >= 250);
});

test('Redis outage increases checkpoint frequency to the configured outage interval', () => {
  const result = decideCaptainLocationCheckpoint({...base, redisAvailable: false, nowMs: 955_000});
  assert.equal(result.shouldPersist, true);
  assert.equal(result.reason, 'REDIS_UNAVAILABLE');
});

test('OFF and SHADOW modes preserve legacy per-location persistence', () => {
  for (const mode of ['off', 'shadow']) {
    const result = decideCaptainLocationCheckpoint({...base, mode, nowMs: 941_000});
    assert.equal(result.shouldPersist, true);
    assert.equal(result.reason, 'COMPATIBILITY_MODE');
  }
});

test('offline, reserved or already-assigned Captains preserve legacy location persistence and do not optimize away writes', () => {
  const result = decideCaptainLocationCheckpoint({...base, dispatchEligible: false, nowMs: 941_000});
  assert.equal(result.shouldPersist, true);
  assert.equal(result.reason, 'NOT_DISPATCH_ELIGIBLE');
});

test('invalid/missing checkpoint coordinates force a durable bootstrap checkpoint', () => {
  const result = decideCaptainLocationCheckpoint({...base, lastCheckpointLongitude: null, nowMs: 941_000});
  assert.equal(result.shouldPersist, true);
  assert.equal(result.reason, 'INITIAL_CHECKPOINT');
});

test('distance helper is symmetric and uses earth-distance only for checkpoint policy', () => {
  const a = {latitude:23.1,longitude:72.5};
  const b = {latitude:23.101,longitude:72.5};
  assert.ok(distanceBetweenCoordinatesMeters(a,b) > 100);
  assert.equal(distanceBetweenCoordinatesMeters(a,b), distanceBetweenCoordinatesMeters(b,a));
});


test('invalid received requests do not distort validated-update denominators or eligible GEO ratios', () => {
  const before = getCaptainLocationOptimizationMetrics();
  recordCaptainLocationUpdateReceived(); // a request is counted before coordinate/fix validation
  const invalidAfter = getCaptainLocationOptimizationMetrics();
  assert.equal(invalidAfter.locationUpdateRequestsReceived, before.locationUpdateRequestsReceived + 1);
  assert.equal(invalidAfter.locationUpdatesValidated, before.locationUpdatesValidated);
  assert.equal(invalidAfter.validatedUpdateRatio, Number((invalidAfter.locationUpdatesValidated / invalidAfter.locationUpdateRequestsReceived).toFixed(4)));
  recordCaptainLocationUpdateValidated();
  const validAfter = getCaptainLocationOptimizationMetrics();
  assert.equal(validAfter.locationUpdatesValidated, before.locationUpdatesValidated + 1);
  assert.ok('eligibleRedisGeoUpsertAttemptsPerValidatedLocationUpdate' in validAfter);
  assert.equal('redisOperationsPerLocationUpdate' in validAfter, false);
  assert.equal('mongoReadsPerLocationUpdate' in validAfter, false);
  assert.match(validAfter.measurementDefinitions.captainAuthSnapshotReads,/not every MongoDB read/);
  assert.match(validAfter.measurementDefinitions.eligibleRedisGeoUpsertAttempts,/not a count of all Redis commands/);
});
