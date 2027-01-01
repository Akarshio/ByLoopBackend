import test from 'node:test';
import assert from 'node:assert/strict';
import { createDispatchGeoService } from '../services/redis-dispatch-geo.core.ts';

const prefix = 'test:tenant:v1:';
const fresh = Date.now();

function fakeRedis({ ids = [], metadata = {}, lastSeen = {}, geoMembers = [], geoCoordinates = {}, fail = false } = {}) {
  const calls = [];
  const geo = new Set(geoMembers.length ? geoMembers : ids);
  const seen = new Map(Object.entries(lastSeen).map(([id, value]) => [id, Number(value)]));
  const meta = new Map(Object.entries(metadata));
  let afterMetadataSnapshot = null;
  return {
    calls, geo, seen, meta,
    setAfterMetadataSnapshot(hook) { afterMetadataSnapshot = hook; },
    async eval(script, keys, args) {
      calls.push({ script, keys, args });
      if (fail) throw new Error('simulated Upstash outage');
      if (script.includes("GEOADD")) {
        const id = args[2];
        const incoming = JSON.parse(args[4]);
        const previousRaw = meta.get(keys[2]);
        const previous = previousRaw ? JSON.parse(previousRaw) : {};
        const previousVersion = Number(previous.eligibilityVersion ?? 0);
        const incomingVersion = Number(incoming.eligibilityVersion ?? 0);
        const previousWatermark = Number(previous.lastAcceptedFixTimestampMs ?? previous.fixTimestampMs ?? 0);
        if (previousVersion > incomingVersion) return 0;
        if (!previous.removed && Number(previous.lastSeenAt ?? 0) > Number(args[3])) return 0;
        if (previousWatermark > 0 && Number(incoming.fixTimestampMs ?? 0) > 0 && Number(incoming.fixTimestampMs) < previousWatermark) return 0;
        incoming.lastAcceptedFixTimestampMs = Number(incoming.fixTimestampMs ?? 0) > 0
          ? Number(incoming.fixTimestampMs) : previousWatermark > 0 ? previousWatermark : null;
        incoming.generation = Number(previous.generation ?? 0) + 1;
        incoming.eligibilityVersion = incomingVersion;
        delete incoming.removed;
        geo.add(id); seen.set(id, Number(args[3])); meta.set(keys[2], JSON.stringify(incoming)); return 1;
      }
      if (script.includes("GEOSEARCH")) {
        const selected = ids.length ? ids : [...geo];
        return selected.map(id => {
          const value = meta.get(`${prefix}dispatch:v1:captains:meta:${id}`);
          const parsed = value ? JSON.parse(value) : {};
          const coordinates = geoCoordinates[id] ?? [parsed.longitude ?? 72.5, parsed.latitude ?? 23.1];
          return [id, coordinates];
        });
      }
      if (script.includes('local captainId = ARGV[index - 1]')) {
        const snapshot = [];
        args.forEach((id, index) => {
          snapshot.push(meta.get(keys[index + 1]) ?? '');
          snapshot.push(seen.has(id) ? String(seen.get(id)) : '');
        });
        if (afterMetadataSnapshot) await afterMetadataSnapshot({ ids: [...args], snapshot: [...snapshot] });
        return snapshot;
      }
      if (script.includes('local currentMetadata = redis.call') && script.includes('expectedVersion')) {
        const id = args[0];
        const previousRaw = meta.get(keys[2]) ?? '';
        const previous = previousRaw ? JSON.parse(previousRaw) : {};
        const currentVersion = Number(previous.eligibilityVersion ?? 0);
        const expectedVersion = Number(args[1]);
        if (currentVersion > expectedVersion) return 0;
        const notAfterLastSeenAt = args[2] === '' ? null : Number(args[2]);
        if (currentVersion === expectedVersion && notAfterLastSeenAt !== null) {
          const metadataSeen = Number(previous.lastSeenAt ?? 0);
          const indexedSeen = seen.has(id) ? Number(seen.get(id)) : 0;
          if (metadataSeen > notAfterLastSeenAt || indexedSeen > notAfterLastSeenAt) return 0;
        }
        const tombstone = {
          lastSeenAt: Number(previous.lastSeenAt ?? 0),
          eligibilityVersion: expectedVersion,
          lastAcceptedFixTimestampMs: Number(previous.lastAcceptedFixTimestampMs ?? previous.fixTimestampMs ?? 0) || null,
          generation: Number(previous.generation ?? 0) + 1,
          removed: true,
        };
        geo.delete(id); seen.delete(id); meta.set(keys[2], JSON.stringify(tombstone)); return 1;
      }
      if (script.includes('local currentMetadata = redis.call') && !script.includes('cutoffScore')) {
        const id = args[0];
        const currentMetadata = meta.get(keys[2]) ?? '';
        const currentSeen = seen.has(id) ? String(seen.get(id)) : '';
        if (currentMetadata !== args[1] || currentSeen !== args[2]) return 0;
        const previous = currentMetadata ? JSON.parse(currentMetadata) : {};
        const tombstone = {
          eligibilityVersion: Number(previous.eligibilityVersion ?? 0),
          lastAcceptedFixTimestampMs: Number(previous.lastAcceptedFixTimestampMs ?? previous.fixTimestampMs ?? 0) || null,
          generation: Number(previous.generation ?? 0) + 1,
          removed: true,
        };
        geo.delete(id); seen.delete(id); meta.set(keys[2], JSON.stringify(tombstone)); return 1;
      }
      if (script.includes("return redis.call('ZRANGEBYSCORE'")) {
        const cutoff = Number(args[0]); const limit = Number(args[1]);
        return [...seen.entries()].filter(([, score]) => score <= cutoff).sort((a,b) => a[1]-b[1]).slice(0, limit).map(([id]) => id);
      }
      if (script.includes("return redis.call('ZSCAN'")) {
        const pairs = [...geo].flatMap(id => [id, '0']);
        return ['0', pairs];
      }
      if (script.includes("hasLastSeen")) {
        const removed = [];
        args.slice(0, -1).forEach((id, index) => {
          if (!seen.has(id) || !meta.has(keys[index + 2])) {
            const previousRaw = meta.get(keys[index + 2]) ?? '';
            const previous = previousRaw ? JSON.parse(previousRaw) : {};
            geo.delete(id); seen.delete(id);
            if (previousRaw) meta.set(keys[index + 2], JSON.stringify({ eligibilityVersion:Number(previous.eligibilityVersion ?? 0), lastAcceptedFixTimestampMs:Number(previous.lastAcceptedFixTimestampMs ?? previous.fixTimestampMs ?? 0)||null, generation:Number(previous.generation ?? 0)+1, removed:true }));
            else meta.delete(keys[index + 2]);
            removed.push(id);
          }
        });
        return removed;
      }
      if (script.includes("cutoffScore")) {
        const cutoff = Number(args.at(-2)); const removed = [];
        for (let index = 0; index < args.length - 2; index += 3) {
          const id = args[index]; const expectedRaw = args[index + 1]; const expectedScore = args[index + 2];
          const currentRaw = meta.get(keys[Math.floor(index / 3) + 2]) ?? '';
          const currentScore = seen.has(id) ? String(seen.get(id)) : '';
          if (currentRaw === expectedRaw && currentScore === expectedScore && seen.has(id) && seen.get(id) <= cutoff) {
            const previous = currentRaw ? JSON.parse(currentRaw) : {};
            const tombstone = { eligibilityVersion:Number(previous.eligibilityVersion ?? 0), lastAcceptedFixTimestampMs:Number(previous.lastAcceptedFixTimestampMs ?? previous.fixTimestampMs ?? 0)||null, generation:Number(previous.generation ?? 0)+1, removed:true };
            geo.delete(id); seen.delete(id); meta.set(keys[Math.floor(index / 3) + 2], JSON.stringify(tombstone)); removed.push(id);
          }
        }
        return removed;
      }
      if (script.includes("ZREM")) {
        const id = args[0]; geo.delete(id); seen.delete(id); meta.delete(keys[2]); return 1;
      }
      return 1;
    },
  };
}
function service(redis, now = () => fresh) {
  return createDispatchGeoService({ getClient: () => redis, key: key => `${prefix}${key}`, enabled: () => true, now, cooldownMs: 60_000, geoTtlSeconds: 180, locationMaxAgeMs: 120_000, maxFixAgeMs: 60_000 });
}

test('GEO upsert atomically updates GEO, last-seen ZSET and bounded freshness metadata under existing prefix', async () => {
  const redis = fakeRedis(); const geo = service(redis);
  assert.equal(await geo.upsertCaptain('captain-1', 72.5, 23.1, fresh), true);
  const call = redis.calls[0];
  assert.match(call.script, /GEOADD/); assert.match(call.script, /ZADD/); assert.match(call.script, /SET.*EX/s);
  assert.deepEqual(call.keys, [`${prefix}dispatch:v1:captains:geo`, `${prefix}dispatch:v1:captains:last-seen`, `${prefix}dispatch:v1:captains:meta:captain-1`]);
  assert.deepEqual(call.args.slice(0, 4), ['72.5', '23.1', 'captain-1', String(fresh)]);
  assert.equal(redis.geo.has('captain-1'), true);
  assert.equal(redis.seen.get('captain-1'), fresh);
});

test('older in-flight live fix cannot overwrite newer Redis coordinates or heading metadata', async () => {
  const redis = fakeRedis(); const geo = service(redis);
  const newer = fresh + 2_000;
  const [first, older] = await Promise.all([
    geo.upsertCaptainSnapshot('captain-order', 72.51, 23.11, newer, {fixTimestampMs:newer,headingDegrees:180,headingSpeedMps:4,headingAccuracyM:5,headingUpdatedAt:newer}),
    geo.upsertCaptainSnapshot('captain-order', 72.49, 23.09, newer + 1, {fixTimestampMs:fresh,headingDegrees:0,headingSpeedMps:3,headingAccuracyM:6,headingUpdatedAt:newer + 1}),
  ]);
  assert.deepEqual(first, {available:true,applied:true});
  assert.deepEqual(older, {available:true,applied:false});
  const saved = JSON.parse(redis.meta.get(`${prefix}dispatch:v1:captains:meta:captain-order`));
  assert.equal(saved.longitude,72.51); assert.equal(saved.latitude,23.11); assert.equal(saved.headingDegrees,180);
  assert.equal(geo.getMetrics().staleUpdatesIgnored,1);
});

test('freshness metadata TTL cannot expire before the configured location freshness window plus cleanup margin', async () => {
  const redis = fakeRedis();
  const geo = createDispatchGeoService({ getClient: () => redis, key: key => `${prefix}${key}`, enabled: () => true, now: () => fresh, cooldownMs: 60_000, geoTtlSeconds: 30, locationMaxAgeMs: 120_000, maxFixAgeMs: 60_000 });
  assert.equal(await geo.upsertCaptain('captain-ttl', 72.5, 23.1, fresh), true);
  assert.equal(redis.calls[0].args[5], '150');
});

test('GEO search maps member IDs to their own metadata and removes stale members from both indexes', async () => {
  const redis = fakeRedis({ ids: ['fresh-1', 'stale-1'], metadata: {
    'test:tenant:v1:dispatch:v1:captains:meta:fresh-1': JSON.stringify({lastSeenAt:fresh,longitude:72.5,latitude:23.1,headingDegrees:90,headingSpeedMps:3,headingAccuracyM:8,headingUpdatedAt:fresh,fixTimestampMs:fresh}),
    'test:tenant:v1:dispatch:v1:captains:meta:stale-1': JSON.stringify({lastSeenAt:fresh - 60 * 60_000,longitude:72.5,latitude:23.1}),
  }, lastSeen: {'fresh-1':fresh, 'stale-1':fresh - 60 * 60_000} });
  const geo = service(redis);
  const result = await geo.searchNearby(72.5, 23.1, 10, 12);
  assert.equal(result.available, true);
  assert.deepEqual(result.captainIds, ['fresh-1']);
  assert.deepEqual(result.captains[0], {captainId:'fresh-1',snapshotToken:{metadataRaw:redis.meta.get(`${prefix}dispatch:v1:captains:meta:fresh-1`),lastSeenScore:String(fresh)},longitude:72.5,latitude:23.1,lastSeenAt:fresh,fixTimestampMs:fresh,headingDegrees:90,headingSpeedMps:3,headingAccuracyM:8,headingUpdatedAt:fresh});
  const search = redis.calls.find(call => call.script.includes('GEOSEARCH'));
  assert.match(search.script, /FROMLONLAT/); assert.match(search.script, /BYRADIUS/); assert.match(search.script, /WITHCOORD/); assert.equal(search.args[3], '12');
  assert.equal(redis.geo.has('stale-1'), false); assert.equal(redis.seen.has('stale-1'), false);
  assert.equal(geo.getMetrics().staleRemoved, 1);
});

test('invalid coordinates and radius are rejected before provider access', async () => {
  const redis = fakeRedis(); const geo = service(redis);
  await assert.rejects(() => geo.upsertCaptain('c1', 181, 0), TypeError);
  await assert.rejects(() => geo.searchNearby(0, 91, 10, 5), TypeError);
  assert.equal(redis.calls.length, 0);
});

test('dispatch GEO outage opens only its independent breaker and returns unavailable for Mongo fallback', async () => {
  const redis = fakeRedis({ fail: true }); const geo = service(redis);
  assert.equal(await geo.upsertCaptain('c1', 72.5, 23.1), false);
  assert.deepEqual(await geo.searchNearby(72.5, 23.1, 10, 12), { available: false, captainIds: [], captains: [] });
  assert.equal(geo.getMetrics().circuit.state, 'open'); assert.equal(geo.getMetrics().unavailable, 2);
});

test('disabled GEO does not access the shared Redis client', async () => {
  let clientReads = 0;
  const geo = createDispatchGeoService({ getClient: () => { clientReads += 1; return fakeRedis(); }, key: key => `${prefix}${key}`, enabled: () => false, cooldownMs: 60_000, geoTtlSeconds: 180, locationMaxAgeMs: 120_000, maxFixAgeMs: 60_000 });
  assert.equal(await geo.removeCaptain('c1'), false); assert.equal(clientReads, 0);
});

test('dispatch GEO operation timeout opens only the dispatch circuit and is bounded', async () => {
  const geo = createDispatchGeoService({ getClient: () => ({ eval: () => new Promise(() => {}) }), key: key => `${prefix}${key}`, enabled: () => true, cooldownMs: 60_000, geoTtlSeconds: 180, locationMaxAgeMs: 120_000, operationTimeoutMs: 10 });
  const started = Date.now(); assert.equal(await geo.upsertCaptain('slow-captain', 72.5, 23.1), false);
  assert.ok(Date.now() - started < 250); assert.equal(geo.getMetrics().circuit.state, 'open'); assert.equal(geo.getMetrics().unavailable, 1);
});

test('bounded stale pruning cleans GEO, last-seen and only the Captain dispatch metadata', async () => {
  const staleAt = fresh - 600_000;
  const metaKey = `${prefix}dispatch:v1:captains:meta:stale-captain`;
  const redis = fakeRedis({ geoMembers:['stale-captain'], lastSeen:{'stale-captain':staleAt}, metadata:{[metaKey]:JSON.stringify({lastSeenAt:staleAt})} });
  const geo = service(redis);
  const result = await geo.pruneStaleCaptains(25);
  assert.deepEqual(result, {available:true, pruned:1});
  assert.equal(redis.geo.has('stale-captain'), false);
  assert.equal(redis.seen.has('stale-captain'), false);
  assert.equal(JSON.parse(redis.meta.get(metaKey)).removed, true);
  assert.deepEqual(redis.calls[0].keys, [`${prefix}dispatch:v1:captains:last-seen`]);
  assert.ok(redis.calls.some(call => call.script.includes('ZREM') && call.keys.includes(metaKey)));
});

test('bounded orphan pruning migrates old GEO members without companion last-seen metadata', async () => {
  const redis = fakeRedis({ geoMembers:['legacy-orphan'] });
  const geo = service(redis);
  const result = await geo.pruneOrphanedGeoMembers(10);
  assert.deepEqual(result, {available:true, removed:1});
  assert.equal(redis.geo.has('legacy-orphan'), false);
  assert.equal(geo.getMetrics().orphanedRemoved, 1);
  assert.ok(redis.calls.some(call => call.script.includes('ZSCAN')));
});

test('captain removal atomically deletes GEO and companion last-seen membership', async () => {
  const redis = fakeRedis({geoMembers:['c1'], lastSeen:{c1:fresh}, metadata:{[`${prefix}dispatch:v1:captains:meta:c1`]:JSON.stringify({lastSeenAt:fresh,longitude:72.5,latitude:23.1})}});
  const geo = service(redis);
  assert.equal(await geo.removeCaptain('c1'), true);
  assert.equal(redis.geo.has('c1'), false); assert.equal(redis.seen.has('c1'), false);
  assert.ok(redis.calls[0].keys.includes(`${prefix}dispatch:v1:captains:last-seen`));
});

test('stale pruning and orphan scan both fail closed during a dispatch Redis outage', async () => {
  const geo = service(fakeRedis({fail:true}));
  assert.deepEqual(await geo.pruneStaleCaptains(10), {available:false, pruned:0});
  assert.deepEqual(await geo.pruneOrphanedGeoMembers(10), {available:false, removed:0});
  assert.equal(geo.getMetrics().circuit.state, 'open');
});

test('GEO search skips a coordinate snapshot changed between GEOSEARCH and metadata read', async () => {
  const redis = fakeRedis({
    ids:['moving-captain'],
    geoCoordinates:{'moving-captain':[72.5,23.1]},
    metadata:{[`${prefix}dispatch:v1:captains:meta:moving-captain`]:JSON.stringify({lastSeenAt:fresh,longitude:72.6,latitude:23.2})},
    lastSeen:{'moving-captain':fresh},
  });
  const geo = service(redis);
  const result = await geo.searchNearby(72.5,23.1,10,10);
  assert.deepEqual(result,{available:true,captainIds:[],captains:[]});
  assert.equal(geo.getMetrics().concurrentUpdateSkipped,1);
  assert.equal(redis.geo.has('moving-captain'),true);
});

test('GEO search accepts normal geohash quantization and routes with exact Redis metadata coordinates', async () => {
  const redis = fakeRedis({
    ids:['quantized-captain'],
    geoCoordinates:{'quantized-captain':[72.500004,23.100003]},
    metadata:{[`${prefix}dispatch:v1:captains:meta:quantized-captain`]:JSON.stringify({lastSeenAt:fresh,longitude:72.5,latitude:23.1})},
    lastSeen:{'quantized-captain':fresh},
  });
  const geo = service(redis);
  const result = await geo.searchNearby(72.5,23.1,10,10);
  assert.equal(result.available,true);
  assert.deepEqual(result.captainIds,['quantized-captain']);
  assert.deepEqual([result.captains[0].longitude,result.captains[0].latitude],[72.5,23.1]);
});


test('stale search snapshot cannot delete a newer concurrent location upsert', async () => {
  const staleAt = fresh - 60 * 60_000;
  const id = 'stale-then-refreshed';
  const metadataKey = `${prefix}dispatch:v1:captains:meta:${id}`;
  const redis = fakeRedis({
    ids: [id], geoMembers: [id], lastSeen: { [id]: staleAt },
    metadata: { [metadataKey]: JSON.stringify({ lastSeenAt: staleAt, longitude: 72.5, latitude: 23.1, fixTimestampMs: null }) },
  });
  const geo = service(redis);
  redis.setAfterMetadataSnapshot(async () => {
    redis.setAfterMetadataSnapshot(null);
    await geo.upsertCaptainSnapshot(id, 72.51, 23.11, fresh, { fixTimestampMs: fresh });
  });
  const firstSearch = await geo.searchNearby(72.5, 23.1, 10, 10);
  assert.deepEqual(firstSearch.captainIds, []); // old snapshot is stale
  assert.equal(redis.geo.has(id), true); // fresh upsert survived conditional delete
  assert.equal(redis.seen.get(id), fresh);
  const secondSearch = await geo.searchNearby(72.5, 23.1, 10, 10);
  assert.deepEqual(secondSearch.captainIds, [id]);
  assert.equal(JSON.parse(redis.meta.get(metadataKey)).longitude, 72.51);
  assert.equal(geo.getMetrics().conditionalRemoveSkipped, 1);
});



test('snapshot generation changes when an identical location is re-indexed after eligibility changes', async () => {
  const id='same-location-reindexed';
  const metaKey=`${prefix}dispatch:v1:captains:meta:${id}`;
  const redis=fakeRedis({ids:[id],geoMembers:[id],lastSeen:{[id]:fresh},metadata:{
    [metaKey]:JSON.stringify({generation:3,lastSeenAt:fresh,longitude:72.5,latitude:23.1,fixTimestampMs:null}),
  }});
  const geo=service(redis);
  const previous=(await geo.searchNearby(72.5,23.1,10,10)).captains[0];
  // A lifecycle re-index can have the same saved coordinates and checkpoint
  // timestamp. Its generation still changes and invalidates the old token.
  await geo.upsertCaptainSnapshot(id,72.5,23.1,fresh);
  const updatedMeta=JSON.parse(redis.meta.get(metaKey));
  assert.equal(updatedMeta.generation,4);
  const removal=await geo.removeCaptainIfSnapshot(id,previous.snapshotToken);
  assert.deepEqual(removal,{available:true,removed:false});
  assert.equal(redis.geo.has(id),true);
  assert.deepEqual((await geo.searchNearby(72.5,23.1,10,10)).captainIds,[id]);
});

test('Redis primary uses server-receipt freshness: fresh and exact-boundary snapshots are eligible, stale snapshots are removed', async () => {
  let nowMs = fresh;
  const ids = ['fresh-fix', 'borderline-fix', 'stale-fix'];
  const metadata = {};
  const lastSeen = {};
  for (const [id, age] of [['fresh-fix', 0], ['borderline-fix', 120_000], ['stale-fix', 120_001]]) {
    const seen = fresh - age;
    lastSeen[id] = seen;
    metadata[`${prefix}dispatch:v1:captains:meta:${id}`] = JSON.stringify({ lastSeenAt: seen, longitude: 72.5, latitude: 23.1, fixTimestampMs: seen });
  }
  const redis = fakeRedis({ ids, geoMembers: ids, metadata, lastSeen });
  const geo = createDispatchGeoService({ getClient: () => redis, key: key => `${prefix}${key}`, enabled: () => true, now: () => nowMs, cooldownMs: 60_000, geoTtlSeconds: 180, locationMaxAgeMs: 120_000, maxFixAgeMs: 60_000 });
  const result = await geo.searchNearby(72.5, 23.1, 10, 10);
  assert.deepEqual(result.captainIds, ['fresh-fix', 'borderline-fix']);
  assert.equal(redis.geo.has('stale-fix'), false);
  nowMs += 1;
});

test('a 60-second-old device fix at receipt may remain dispatch-fresh until the unchanged 120-second server window expires', async () => {
  let nowMs = fresh;
  const id = 'effective-age-boundary';
  const receivedAt = fresh;
  const fixAt = receivedAt - 60_000;
  const redis = fakeRedis({ ids: [id], geoMembers: [id], lastSeen: { [id]: receivedAt }, metadata: {
    [`${prefix}dispatch:v1:captains:meta:${id}`]: JSON.stringify({ lastSeenAt: receivedAt, longitude: 72.5, latitude: 23.1, fixTimestampMs: fixAt }),
  } });
  const geo = createDispatchGeoService({ getClient: () => redis, key: key => `${prefix}${key}`, enabled: () => true, now: () => nowMs, cooldownMs: 60_000, geoTtlSeconds: 180, locationMaxAgeMs: 120_000, maxFixAgeMs: 60_000 });
  nowMs = receivedAt + 120_000;
  assert.deepEqual((await geo.searchNearby(72.5, 23.1, 10, 10)).captainIds, [id]);
  nowMs += 1;
  assert.deepEqual((await geo.searchNearby(72.5, 23.1, 10, 10)).captainIds, []);
});


test('Redis rejects a fix older than the configured ingress maximum even while its server receipt is fresh', async () => {
  const id='fix-too-old-at-receipt';
  const redis=fakeRedis({ids:[id],geoMembers:[id],lastSeen:{[id]:fresh},metadata:{
    [`${prefix}dispatch:v1:captains:meta:${id}`]:JSON.stringify({lastSeenAt:fresh,longitude:72.5,latitude:23.1,fixTimestampMs:fresh-60_001}),
  }});
  const result=await service(redis).searchNearby(72.5,23.1,10,5);
  assert.deepEqual(result.captainIds,[]);
  assert.equal(redis.geo.has(id),false);
});

test('GEO member with missing last-seen companion is conditionally removed even if metadata exists', async () => {
  const id='missing-seen-score';
  const redis=fakeRedis({ids:[id],geoMembers:[id],metadata:{
    [`${prefix}dispatch:v1:captains:meta:${id}`]:JSON.stringify({lastSeenAt:fresh,longitude:72.5,latitude:23.1}),
  }});
  const result=await service(redis).searchNearby(72.5,23.1,10,5);
  assert.deepEqual(result.captainIds,[]);
  assert.equal(redis.geo.has(id),false);
});


test('timestamp-less legacy Redis location preserves the last accepted device-fix ordering watermark', async () => {
  const id = 'legacy-fix-watermark';
  const t0 = fresh - 10_000;
  const t2 = fresh - 2_000;
  const t1 = fresh - 4_000;
  const redis = fakeRedis();
  const geo = service(redis);

  // The MongoDB checkpoint is still T0 while Redis accepts the fresher T2 fix.
  assert.deepEqual(await geo.upsertCaptainSnapshot(id, 72.51, 23.11, fresh - 1_000, {
    fixTimestampMs: t2,
    eligibilityVersion: 7,
  }), { available: true, applied: true });
  const firstMetadata = JSON.parse(redis.meta.get(`${prefix}dispatch:v1:captains:meta:${id}`));
  assert.equal(firstMetadata.lastAcceptedFixTimestampMs, t2);

  // Legacy caller advances server receive time and location but knows no physical fix time.
  assert.deepEqual(await geo.upsertCaptainSnapshot(id, 72.52, 23.12, fresh - 500, {
    fixTimestampMs: null,
    eligibilityVersion: 7,
  }), { available: true, applied: true });
  const afterLegacy = JSON.parse(redis.meta.get(`${prefix}dispatch:v1:captains:meta:${id}`));
  assert.equal(afterLegacy.fixTimestampMs, null);
  assert.equal(afterLegacy.lastAcceptedFixTimestampMs, t2);

  // T1 is newer than the Mongo checkpoint T0 but older than the Redis-only T2.
  const older = await geo.upsertCaptainSnapshot(id, 72.49, 23.09, fresh, {
    fixTimestampMs: t1,
    eligibilityVersion: 7,
  });
  assert.deepEqual(older, { available: true, applied: false });
  const current = JSON.parse(redis.meta.get(`${prefix}dispatch:v1:captains:meta:${id}`));
  assert.deepEqual([current.longitude, current.latitude], [72.52, 23.12]);
  assert.equal(current.fixTimestampMs, null); // physical fix age remains unknown
  assert.equal(current.lastAcceptedFixTimestampMs, t2); // ordering watermark remains known
  assert.equal(current.lastSeenAt, fresh - 500);
  const discovered = await geo.searchNearby(72.52, 23.12, 10, 10);
  assert.deepEqual(discovered.captainIds, [id]);
  assert.equal(discovered.captains[0].fixTimestampMs, null);
});

test('legacy Redis metadata migrates fixTimestampMs into lastAcceptedFixTimestampMs atomically', async () => {
  const id = 'legacy-metadata-migration';
  const oldFix = fresh - 5_000;
  const metadataKey = `${prefix}dispatch:v1:captains:meta:${id}`;
  const redis = fakeRedis({
    geoMembers: [id],
    lastSeen: { [id]: fresh - 1_000 },
    metadata: { [metadataKey]: JSON.stringify({ lastSeenAt: fresh - 1_000, longitude: 72.5, latitude: 23.1, fixTimestampMs: oldFix, generation: 4 }) },
  });
  const result = await service(redis).upsertCaptainSnapshot(id, 72.51, 23.11, fresh, { fixTimestampMs: null, eligibilityVersion: 0 });
  assert.deepEqual(result, { available: true, applied: true });
  const migrated = JSON.parse(redis.meta.get(metadataKey));
  assert.equal(migrated.fixTimestampMs, null);
  assert.equal(migrated.lastAcceptedFixTimestampMs, oldFix);
  assert.equal(migrated.generation, 5);
});

test('lifecycle tombstone prevents an old ineligible snapshot removing a newer eligible generation', async () => {
  const id = 'lifecycle-version-race';
  const redis = fakeRedis();
  const firstBackend = service(redis);
  const secondBackend = service(redis);
  assert.deepEqual(await firstBackend.upsertCaptainSnapshot(id, 72.5, 23.1, fresh - 2_000, { eligibilityVersion: 10 }), { available: true, applied: true });

  // OFF / unavailable / assigned / suspended generation 11 writes a tombstone.
  assert.deepEqual(await firstBackend.removeCaptainIfEligibilityVersion(id, 11), { available: true, removed: true });
  assert.equal(redis.geo.has(id), false);
  const tombstone = JSON.parse(redis.meta.get(`${prefix}dispatch:v1:captains:meta:${id}`));
  assert.equal(tombstone.eligibilityVersion, 11);
  assert.equal(tombstone.removed, true);

  // ON / completed / reservation released / reactivated generation 12 is indexed.
  assert.deepEqual(await secondBackend.upsertCaptainSnapshot(id, 72.51, 23.11, fresh, { eligibilityVersion: 12 }), { available: true, applied: true });
  // Delayed removals from other Backend instances at generation 10/11 must skip.
  assert.deepEqual(await firstBackend.removeCaptainIfEligibilityVersion(id, 10), { available: true, removed: false });
  assert.deepEqual(await secondBackend.removeCaptainIfEligibilityVersion(id, 11), { available: true, removed: false });
  // A delayed location upsert carrying the pre-transition generation cannot resurrect or move the member.
  assert.deepEqual(await firstBackend.upsertCaptainSnapshot(id, 72.49, 23.09, fresh + 1, { eligibilityVersion: 10 }), { available: true, applied: false });
  const current = JSON.parse(redis.meta.get(`${prefix}dispatch:v1:captains:meta:${id}`));
  assert.equal(current.eligibilityVersion, 12);
  assert.equal(current.removed, undefined);
  assert.deepEqual([current.longitude, current.latitude], [72.51, 23.11]);
  assert.equal(redis.geo.has(id), true);
});

test('lifecycle generation protects identical coordinate re-indexes across job, availability, reservation and suspension races', async () => {
  const scenarios = [
    ['active job completion', 20, 21],
    ['availability OFF then ON', 30, 31],
    ['reservation release', 40, 41],
    ['suspension/reactivation', 50, 51],
    ['multiple Backend instances', 60, 61],
  ];
  for (const [label, oldVersion, newVersion] of scenarios) {
    const id = `lifecycle-${String(label).replace(/[^a-z]+/gi, '-').toLowerCase()}`;
    const redis = fakeRedis();
    const first = service(redis);
    const second = service(redis);
    assert.deepEqual(await first.upsertCaptainSnapshot(id, 72.5, 23.1, fresh - 100, { eligibilityVersion: oldVersion }), { available: true, applied: true }, label);
    // New generation can publish the exact same checkpoint coordinate/time.
    assert.deepEqual(await second.upsertCaptainSnapshot(id, 72.5, 23.1, fresh - 100, { eligibilityVersion: newVersion }), { available: true, applied: true }, label);
    assert.deepEqual(await first.removeCaptainIfEligibilityVersion(id, oldVersion), { available: true, removed: false }, label);
    assert.deepEqual(await second.searchNearby(72.5, 23.1, 10, 5).then(x => x.captainIds), [id], label);
  }
});

test('conditional stale-search removal leaves a lifecycle tombstone retaining fix and eligibility watermarks', async () => {
  const id = 'snapshot-removal-tombstone';
  const key = `${prefix}dispatch:v1:captains:meta:${id}`;
  const redis = fakeRedis({
    ids:[id], geoMembers:[id], lastSeen:{[id]:fresh-60*60_000},
    metadata:{[key]:JSON.stringify({generation:4,eligibilityVersion:9,lastSeenAt:fresh-60*60_000,longitude:72.5,latitude:23.1,fixTimestampMs:fresh-5_000,lastAcceptedFixTimestampMs:fresh-5_000})},
  });
  const geo = service(redis);
  const result = await geo.searchNearby(72.5,23.1,10,5);
  assert.deepEqual(result.captainIds, []);
  const tombstone = JSON.parse(redis.meta.get(key));
  assert.equal(tombstone.removed,true);
  assert.equal(tombstone.eligibilityVersion,9);
  assert.equal(tombstone.lastAcceptedFixTimestampMs,fresh-5_000);
  assert.equal(redis.geo.has(id),false);
});


test('same-generation stale Mongo freshness decision cannot remove a newer Redis live-location generation', async () => {
  const id = 'same-generation-freshness-race';
  const checkpointAt = fresh - 121_000;
  const redis = fakeRedis();
  // Two independent Backend instances share one Redis namespace/client data.
  const cleanupInstance = service(redis, () => fresh);
  const locationInstance = service(redis, () => fresh);
  assert.deepEqual(await cleanupInstance.upsertCaptainSnapshot(id, 72.50, 23.10, checkpointAt, { eligibilityVersion: 17 }), { available: true, applied: true });

  // The cleanup decision was made from the stale Mongo checkpoint timestamp.
  const staleDecision = { notAfterLastSeenAt: checkpointAt };
  // Another instance receives a live update after that checkpoint while the
  // lifecycle version remains unchanged.
  assert.deepEqual(await locationInstance.upsertCaptainSnapshot(id, 72.51, 23.11, checkpointAt + 1_500, { eligibilityVersion: 17 }), { available: true, applied: true });

  assert.deepEqual(await cleanupInstance.removeCaptainIfEligibilityVersion(id, 17, staleDecision), { available: true, removed: false });
  const removalCall = redis.calls.at(-1);
  assert.match(removalCall.script, /redis\.call\('ZSCORE', KEYS\[2\], ARGV\[1\]\)/);
  assert.match(removalCall.script, /metadataLastSeen > notAfterLastSeenAt or indexedLastSeen > notAfterLastSeenAt/);
  assert.deepEqual(removalCall.args.slice(0, 3), [id, '17', String(checkpointAt)]);
  assert.equal(redis.geo.has(id), true);
  const metadata = JSON.parse(redis.meta.get(`${prefix}dispatch:v1:captains:meta:${id}`));
  assert.equal(metadata.eligibilityVersion, 17);
  assert.equal(metadata.lastSeenAt, checkpointAt + 1_500);
  assert.deepEqual([metadata.longitude, metadata.latitude], [72.51, 23.11]);
  const result = await cleanupInstance.searchNearby(72.51, 23.11, 10, 10);
  assert.deepEqual(result.captainIds, [id]);
});

test('pre-expiry reservation removal cannot delete a fresh post-expiry upsert at the same lifecycle version', async () => {
  const id = 'same-generation-reservation-expiry-race';
  const preExpiryDecisionAt = fresh - 2_000;
  const postExpiryLocationAt = fresh - 500;
  const redis = fakeRedis();
  const firstBackend = service(redis, () => fresh);
  const secondBackend = service(redis, () => fresh);
  assert.deepEqual(await firstBackend.upsertCaptainSnapshot(id, 72.50, 23.10, preExpiryDecisionAt, { eligibilityVersion: 23 }), { available: true, applied: true });

  // The old decision observed the reservation before expiry. Time passes
  // without a MongoDB write/version increment; a new request becomes eligible.
  assert.deepEqual(await secondBackend.upsertCaptainSnapshot(id, 72.52, 23.12, postExpiryLocationAt, { eligibilityVersion: 23 }), { available: true, applied: true });
  assert.deepEqual(await firstBackend.removeCaptainIfEligibilityVersion(id, 23, { notAfterLastSeenAt: preExpiryDecisionAt }), { available: true, removed: false });

  const current = JSON.parse(redis.meta.get(`${prefix}dispatch:v1:captains:meta:${id}`));
  assert.equal(current.eligibilityVersion, 23);
  assert.equal(current.lastSeenAt, postExpiryLocationAt);
  assert.deepEqual([current.longitude, current.latitude], [72.52, 23.12]);
  assert.equal(redis.geo.has(id), true);
  assert.deepEqual((await secondBackend.searchNearby(72.52, 23.12, 10, 5)).captainIds, [id]);
});

test('same-generation current ineligible decision still removes a member not newer than its snapshot', async () => {
  const id = 'same-generation-current-offline-removal';
  const seenAt = fresh - 1_000;
  const redis = fakeRedis();
  const backend = service(redis, () => fresh);
  assert.deepEqual(await backend.upsertCaptainSnapshot(id, 72.50, 23.10, seenAt, { eligibilityVersion: 31 }), { available: true, applied: true });
  assert.deepEqual(await backend.removeCaptainIfEligibilityVersion(id, 31, { notAfterLastSeenAt: seenAt }), { available: true, removed: true });
  assert.equal(redis.geo.has(id), false);
  const tombstone = JSON.parse(redis.meta.get(`${prefix}dispatch:v1:captains:meta:${id}`));
  assert.equal(tombstone.eligibilityVersion, 31);
  assert.equal(tombstone.removed, true);
});

test('authoritative lifecycle generation transition removes older membership but rejects delayed old-generation removal', async () => {
  const id = 'same-generation-lifecycle-transition';
  const redis = fakeRedis();
  const oldInstance = service(redis, () => fresh);
  const lifecycleInstance = service(redis, () => fresh);
  assert.deepEqual(await oldInstance.upsertCaptainSnapshot(id, 72.50, 23.10, fresh - 1_000, { eligibilityVersion: 40 }), { available: true, applied: true });
  // Availability OFF / activeJob assignment / suspension atomically advance
  // the Mongo authoritative eligibility generation to 41.
  assert.deepEqual(await lifecycleInstance.removeCaptainIfEligibilityVersion(id, 41), { available: true, removed: true });
  assert.equal(redis.geo.has(id), false);
  // A delayed location request/removal from generation 40 cannot undo it.
  assert.deepEqual(await oldInstance.removeCaptainIfEligibilityVersion(id, 40, { notAfterLastSeenAt: fresh }), { available: true, removed: false });
  assert.deepEqual(await oldInstance.upsertCaptainSnapshot(id, 72.51, 23.11, fresh, { eligibilityVersion: 40 }), { available: true, applied: false });
  assert.equal(redis.geo.has(id), false);
  assert.equal(JSON.parse(redis.meta.get(`${prefix}dispatch:v1:captains:meta:${id}`)).eligibilityVersion, 41);
});
