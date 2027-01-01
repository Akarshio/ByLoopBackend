import test from 'node:test';
import assert from 'node:assert/strict';
import { withRedisLiveCaptainLocation, removeInvalidRedisCandidateSnapshots } from '../services/captain-geo-candidate-policy.ts';
import { createDispatchGeoService } from '../services/redis-dispatch-geo.core.ts';
import { captainMongoFreshLocationFilter, isCaptainServerLocationFresh } from '../services/captain-location-freshness-policy.ts';

test('authoritative Mongo eligibility row uses latest Redis coordinates for route matching', () => {
  const captain = {
    _id: 'captain-1', status: 'ACTIVE', isAvailable: true, activeJobId: null,
    vehicleType: 'BIKE',
    // Deliberately old durable checkpoint: it is not selected by the GEO query.
    location: {type:'Point', coordinates:[72.4,23.0]},
    locationUpdatedAt: new Date(1_000),
  };
  const live = {
    captainId:'captain-1', longitude:72.6, latitude:23.2, lastSeenAt:20_000,
    fixTimestampMs:19_900, headingDegrees:90, headingSpeedMps:4,
    headingAccuracyM:8, headingUpdatedAt:19_950,
  };
  const candidate = withRedisLiveCaptainLocation(captain, live);
  assert.deepEqual(candidate.location, {type:'Point',coordinates:[72.6,23.2]});
  assert.equal(candidate.locationUpdatedAt.getTime(),20_000);
  assert.equal(candidate.headingDegrees,90);
  assert.equal(candidate._id,captain._id);
  assert.equal(candidate.vehicleType,'BIKE');
  assert.equal(captain.location.coordinates[0],72.4);
});

test('missing direction metadata remains unavailable while valid Redis location remains usable', () => {
  const candidate = withRedisLiveCaptainLocation({_id:'captain-2', status:'ACTIVE'}, {
    captainId:'captain-2', longitude:72.6, latitude:23.2, lastSeenAt:20_000,
    fixTimestampMs:null, headingDegrees:null, headingSpeedMps:null,
    headingAccuracyM:null, headingUpdatedAt:null,
  });
  assert.deepEqual(candidate.location.coordinates,[72.6,23.2]);
  assert.equal(candidate.headingDegrees,null);
  assert.equal(candidate.headingUpdatedAt,null);
});


const snapshotPrefix = 'test:geo-snapshot:';
const snapshotNow = Date.now();

function conditionalRedis() {
  const geo = new Set(['mongo-eligibility-race']);
  const seen = new Map([['mongo-eligibility-race', snapshotNow]]);
  const meta = new Map([[`${snapshotPrefix}dispatch:v1:captains:meta:mongo-eligibility-race`, JSON.stringify({lastSeenAt:snapshotNow,longitude:72.5,latitude:23.1})]]);
  return {
    geo, seen, meta,
    async eval(script, keys, args) {
      if (script.includes('GEOSEARCH')) return [...geo].map((id)=>{const raw=meta.get(`${snapshotPrefix}dispatch:v1:captains:meta:${id}`);const value=raw?JSON.parse(raw):{longitude:72.5,latitude:23.1};return [id,[value.longitude,value.latitude]];});
      if (script.includes('local captainId = ARGV[index - 1]')) { const values=[]; args.forEach((id,index)=>{values.push(meta.get(keys[index+1])??'');values.push(seen.has(id)?String(seen.get(id)):'');});return values; }
      if (script.includes('GEOADD')) {
        const id=args[2], data=JSON.parse(args[4]);
        const priorRaw=meta.get(keys[2]); const prior=priorRaw?JSON.parse(priorRaw):{};
        if(Number(prior.eligibilityVersion??0)>Number(data.eligibilityVersion??0)) return 0;
        data.generation=Number(prior.generation??0)+1;
        geo.add(id); seen.set(id,Number(args[3])); meta.set(keys[2],JSON.stringify(data)); return 1;
      }
      if (script.includes('local currentMetadata = redis.call')) {
        const id=args[0], raw=meta.get(keys[2]) ?? '', score=seen.has(id) ? String(seen.get(id)) : '';
        if (raw!==args[1] || score!==args[2]) return 0;
        const prior=raw?JSON.parse(raw):{};
        meta.set(keys[2],JSON.stringify({lastSeenAt:Number(prior.lastSeenAt??0),eligibilityVersion:Number(prior.eligibilityVersion??0),lastAcceptedFixTimestampMs:Number(prior.lastAcceptedFixTimestampMs??prior.fixTimestampMs??0)||null,generation:Number(prior.generation??0)+1,removed:true}));
        geo.delete(id); seen.delete(id); return 1;
      }
      return 1;
    },
  };
}

test('MongoDB ineligible snapshot cleanup cannot remove a concurrently refreshed eligible Captain GEO membership', async () => {
  const redis = conditionalRedis();
  const geo = createDispatchGeoService({getClient:()=>redis,key:key=>`${snapshotPrefix}${key}`,enabled:()=>true,cooldownMs:60_000,geoTtlSeconds:180,locationMaxAgeMs:120_000,maxFixAgeMs:60_000});
  const found = await geo.searchNearby(72.5,23.1,10,5);
  assert.deepEqual(found.captainIds,['mongo-eligibility-race']);

  // Represents a Captain becoming eligible again and publishing a later live
  // location after the MongoDB eligibility read but before its cleanup runs.
  await geo.upsertCaptainSnapshot('mongo-eligibility-race',72.51,23.11,snapshotNow+1_000);
  await removeInvalidRedisCandidateSnapshots(
    ['mongo-eligibility-race'],
    found.captains,
    (id,token)=>geo.removeCaptainIfSnapshot(id,token),
  );
  assert.equal(redis.geo.has('mongo-eligibility-race'),true);
  const refreshed=await geo.searchNearby(72.5,23.1,10,5);
  assert.equal(refreshed.captains[0].longitude,72.51);
});

test('MongoDB fallback freshness filter uses the same inclusive server-receipt boundary as Redis GEO', async () => {
  const now=1_900_000_000_000, maxAge=120_000;
  const filter=captainMongoFreshLocationFilter(now,maxAge);
  const cutoff=filter.locationUpdatedAt.$gte.getTime();
  assert.equal(cutoff,now-maxAge);
  assert.equal(isCaptainServerLocationFresh(now,now,maxAge),true);
  assert.equal(isCaptainServerLocationFresh(cutoff,now,maxAge),true);
  assert.equal(isCaptainServerLocationFresh(cutoff-1,now,maxAge),false);
  const matchesMongoFallback = (serverReceivedAt) => serverReceivedAt.getTime() >= cutoff && serverReceivedAt.getTime() <= filter.locationUpdatedAt.$lte.getTime();
  assert.equal(matchesMongoFallback(new Date(now)),true);
  assert.equal(matchesMongoFallback(new Date(cutoff)),true);
  assert.equal(matchesMongoFallback(new Date(cutoff-1)),false);
  assert.equal(matchesMongoFallback(new Date(now+15_000)),true);
  assert.equal(matchesMongoFallback(new Date(now+15_001)),false);
  assert.equal(filter.locationUpdatedAt.$gte instanceof Date,true);
  assert.equal(filter.locationUpdatedAt.$lte.getTime(),now+15_000);
});


test('Mongo invalid-candidate cleanup cannot delete a newer lifecycle generation with identical coordinates', async () => {
  const redis = conditionalRedis();
  redis.geo.clear(); redis.seen.clear(); redis.meta.clear();
  const id = 'mongo-same-coordinate-generation';
  const metaKey = `${snapshotPrefix}dispatch:v1:captains:meta:${id}`;
  redis.geo.add(id);
  redis.seen.set(id, snapshotNow);
  redis.meta.set(metaKey, JSON.stringify({ generation: 2, eligibilityVersion: 7, lastSeenAt: snapshotNow, longitude: 72.5, latitude: 23.1 }));
  const geo = createDispatchGeoService({ getClient:()=>redis, key:key=>`${snapshotPrefix}${key}`, enabled:()=>true, cooldownMs:60_000, geoTtlSeconds:180, locationMaxAgeMs:120_000, now:()=>snapshotNow });
  const found = await geo.searchNearby(72.5,23.1,10,5);
  assert.deepEqual(found.captainIds, [id]);
  // Simulate reservation release/reactivation with a new authoritative generation,
  // but no coordinate/checkpoint movement.
  const refreshed = await geo.upsertCaptainSnapshot(id,72.5,23.1,snapshotNow,{eligibilityVersion:8});
  assert.deepEqual(refreshed,{available:true,applied:true});
  await removeInvalidRedisCandidateSnapshots([id],found.captains,(captainId,token)=>geo.removeCaptainIfSnapshot(captainId,token));
  assert.equal(redis.geo.has(id),true);
  const next = await geo.searchNearby(72.5,23.1,10,5);
  assert.deepEqual(next.captainIds,[id]);
  assert.equal(JSON.parse(redis.meta.get(metaKey)).eligibilityVersion,8);
});
