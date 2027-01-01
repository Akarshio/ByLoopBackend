import test from 'node:test';
import assert from 'node:assert/strict';
import { persistCaptainLocationCheckpoint } from '../services/captain-location-checkpoint-write.ts';

function matchesConditions(filter, record) {
  if (record._id !== filter._id || record.status !== filter.status) return false;
  if (filter.dispatchEligibilityVersion !== undefined && record.dispatchEligibilityVersion !== filter.dispatchEligibilityVersion) return false;
  return filter.$and.every((condition) => condition.$or.some((clause) => {
    const [field, expression] = Object.entries(clause)[0];
    const value = record[field];
    if (expression === null) return value === null || value === undefined;
    if (expression.$exists === false) return value === undefined;
    if ('$lte' in expression) return value instanceof Date && value.getTime() <= expression.$lte.getTime();
    if ('$lt' in expression) return typeof value === 'number' && value < expression.$lt;
    return false;
  }));
}

function mockCaptainModel(record) {
  const calls=[];
  return {
    calls,
    async updateOne(filter,update) {
      calls.push({filter,update});
      if (!matchesConditions(filter,record)) return {matchedCount:0,modifiedCount:0};
      Object.assign(record,update.$set);
      return {matchedCount:1,modifiedCount:1};
    },
  };
}

function input(overrides={}) {
  return {
    captainId:'captain-1', receivedAt:new Date('2026-12-31T10:00:00.000Z'), longitude:72.5, latitude:23.1,
    directionMetadata:{headingDegrees:null,headingSpeedMps:null,headingAccuracyM:null,headingUpdatedAt:null},
    fixTimestampMs:null, ...overrides,
  };
}

test('actual checkpoint writer persists a first checkpoint with a device fix timestamp', async () => {
  const record={_id:'captain-1',status:'ACTIVE',locationUpdatedAt:null,locationFixTimestampMs:null};
  const model=mockCaptainModel(record);
  const result=await persistCaptainLocationCheckpoint(model,input({fixTimestampMs:Date.parse('2026-12-31T09:59:59.000Z')}));
  assert.equal(result.matchedCount,1);
  assert.equal(record.locationFixTimestampMs,Date.parse('2026-12-31T09:59:59.000Z'));
  assert.equal(model.calls[0].filter.$and.length,2);
  assert.ok(model.calls[0].filter.$and[0].$or.some((x)=>x.locationUpdatedAt?.$exists===false));
});

test('actual checkpoint writer bootstraps a first checkpoint without fixTimestampMs when locationUpdatedAt is null', async () => {
  const record={_id:'captain-1',status:'ACTIVE',locationUpdatedAt:null};
  const model=mockCaptainModel(record);
  const result=await persistCaptainLocationCheckpoint(model,input());
  assert.equal(result.matchedCount,1);
  assert.equal(record.locationUpdatedAt.toISOString(),'2026-12-31T10:00:00.000Z');
  assert.equal('locationFixTimestampMs' in model.calls[0].update.$set,false);
});

test('actual checkpoint writer bootstraps when legacy locationUpdatedAt is missing', async () => {
  const record={_id:'captain-1',status:'ACTIVE'};
  const model=mockCaptainModel(record);
  const result=await persistCaptainLocationCheckpoint(model,input());
  assert.equal(result.matchedCount,1);
  assert.ok(record.locationUpdatedAt instanceof Date);
});

test('older server-received request cannot overwrite a later persisted checkpoint', async () => {
  const record={_id:'captain-1',status:'ACTIVE',locationUpdatedAt:new Date('2026-12-31T10:00:02.000Z'),locationFixTimestampMs:1_798_722_000_000};
  const model=mockCaptainModel(record);
  const before={...record};
  const result=await persistCaptainLocationCheckpoint(model,input({receivedAt:new Date('2026-12-31T10:00:01.000Z'),fixTimestampMs:1_798_722_001_000}));
  assert.equal(result.matchedCount,0);
  assert.deepEqual(record,before);
});

test('older device fix cannot overwrite a later persisted fix even when received later', async () => {
  const newerFix=Date.parse('2026-12-31T10:00:02.000Z');
  const record={_id:'captain-1',status:'ACTIVE',locationUpdatedAt:new Date('2026-12-31T10:00:01.000Z'),locationFixTimestampMs:newerFix};
  const model=mockCaptainModel(record);
  const result=await persistCaptainLocationCheckpoint(model,input({receivedAt:new Date('2026-12-31T10:00:03.000Z'),fixTimestampMs:newerFix-1}));
  assert.equal(result.matchedCount,0);
  assert.equal(record.locationFixTimestampMs,newerFix);
});

test('legacy request without fix timestamp preserves an existing valid locationFixTimestampMs', async () => {
  const priorFix=Date.parse('2026-12-31T09:59:59.000Z');
  const record={_id:'captain-1',status:'ACTIVE',locationUpdatedAt:new Date('2026-12-31T09:59:58.000Z'),locationFixTimestampMs:priorFix};
  const model=mockCaptainModel(record);
  const result=await persistCaptainLocationCheckpoint(model,input({receivedAt:new Date('2026-12-31T10:00:00.000Z')}));
  assert.equal(result.matchedCount,1);
  assert.equal(record.locationFixTimestampMs,priorFix);
  assert.equal('locationFixTimestampMs' in model.calls[0].update.$set,false);
});


test('stale availability generation cannot persist a location checkpoint after offline or re-online transition', async () => {
  const record={_id:'captain-1',status:'ACTIVE',dispatchEligibilityVersion:8,locationUpdatedAt:null,locationFixTimestampMs:null};
  const model=mockCaptainModel(record);
  const result=await persistCaptainLocationCheckpoint(model,input({dispatchEligibilityVersion:7}));
  assert.equal(result.matchedCount,0);
  assert.equal(record.locationUpdatedAt,null);
  assert.equal(model.calls[0].filter.dispatchEligibilityVersion,7);
});

test('current availability generation is part of the atomic Mongo checkpoint predicate', async () => {
  const record={_id:'captain-1',status:'ACTIVE',dispatchEligibilityVersion:8,locationUpdatedAt:null,locationFixTimestampMs:null};
  const model=mockCaptainModel(record);
  const result=await persistCaptainLocationCheckpoint(model,input({dispatchEligibilityVersion:8}));
  assert.equal(result.matchedCount,1);
  assert.equal(model.calls[0].filter.dispatchEligibilityVersion,8);
});
