import test from 'node:test';
import assert from 'node:assert/strict';
import {
  calculateCaptainEdgeDirectionBonus,
  calculateDirectionBonusSeconds,
  decodeGoogleEncodedPolyline,
  getUsableCaptainHeading,
  initialBearingFromEncodedPolyline,
  isCaptainVehicleCompatible,
  sanitizeDispatchHeadingMetadata,
  smallestAngularDifferenceDegrees,
} from '../services/captain-vehicle-direction-policy.ts';
import {scoreAndAssignCaptainBatch} from '../services/captain-matching.service.ts';

const now = new Date('2026-12-31T00:00:00.000Z');
function encodePolyline(points) {
  let previousLat = 0, previousLng = 0, output = '';
  const encodeValue = value => { let v = value < 0 ? ~(value << 1) : (value << 1); let result = ''; while (v >= 0x20) { result += String.fromCharCode((0x20 | (v & 0x1f)) + 63); v >>= 5; } return result + String.fromCharCode(v + 63); };
  for (const point of points) { const lat = Math.round(point[0] * 1e5), lng = Math.round(point[1] * 1e5); output += encodeValue(lat - previousLat) + encodeValue(lng - previousLng); previousLat = lat; previousLng = lng; }
  return output;
}
const heading = (patch = {}) => ({
  status:'ACTIVE', isAvailable:true, activeJobId:null,
  headingDegrees:90, headingSpeedMps:5, headingAccuracyM:8,
  headingUpdatedAt:now, locationUpdatedAt:now, ...patch,
});

test('legacy vehicle types remain unknown and shadow compatible; active requires BIKE or SCOOTY', () => {
  const shadow = {mode:'shadow',allowedByService:{FOOD_DELIVERY:['BIKE','SCOOTY'],BIKE_RIDE:['BIKE','SCOOTY']}};
  const active = {...shadow,mode:'active'};
  for (const job of ['FOOD_DELIVERY','BIKE_RIDE']) {
    assert.equal(isCaptainVehicleCompatible(job,'BIKE',active),true);
    assert.equal(isCaptainVehicleCompatible(job,'SCOOTY',active),true);
    assert.equal(isCaptainVehicleCompatible(job,null,shadow),true);
    assert.equal(isCaptainVehicleCompatible(job,null,active),false);
    assert.equal(isCaptainVehicleCompatible(job,'TRUCK',active),false);
  }
  assert.equal(isCaptainVehicleCompatible('FOOD_DELIVERY',null,{...active,mode:'off'}),true);
});

test('dispatch heading metadata rejects malformed, stationary, inaccurate and out-of-range values', () => {
  assert.deepEqual(sanitizeDispatchHeadingMetadata({headingDegrees:0,speedMps:2,accuracyM:35}),{headingDegrees:0,headingSpeedMps:2,headingAccuracyM:35});
  assert.equal(sanitizeDispatchHeadingMetadata({headingDegrees:360,speedMps:5,accuracyM:5}),null);
  assert.equal(sanitizeDispatchHeadingMetadata({headingDegrees:-1,speedMps:5,accuracyM:5}),null);
  assert.equal(sanitizeDispatchHeadingMetadata({headingDegrees:NaN,speedMps:5,accuracyM:5}),null);
  assert.equal(sanitizeDispatchHeadingMetadata({headingDegrees:30,speedMps:1.9,accuracyM:5}),null);
  assert.equal(sanitizeDispatchHeadingMetadata({headingDegrees:30,speedMps:5,accuracyM:35.1}),null);
  assert.equal(sanitizeDispatchHeadingMetadata({headingDegrees:'30',speedMps:5,accuracyM:5}),null);
});

test('server heading freshness, availability and active job are mandatory', () => {
  assert.equal(getUsableCaptainHeading(heading(),now),90);
  assert.equal(getUsableCaptainHeading(heading({headingUpdatedAt:new Date(now.getTime()-30_001)}),now),null);
  assert.equal(getUsableCaptainHeading(heading({headingSpeedMps:1}),now),null);
  assert.equal(getUsableCaptainHeading(heading({headingAccuracyM:36}),now),null);
  assert.equal(getUsableCaptainHeading(heading({isAvailable:false}),now),null);
  assert.equal(getUsableCaptainHeading(heading({activeJobId:'job'}),now),null);
});

test('circular angular difference and direction bonus remain capped at three seconds', () => {
  assert.equal(smallestAngularDifferenceDegrees(359,1),2);
  assert.equal(calculateDirectionBonusSeconds(0,0,10),3);
  assert.equal(calculateDirectionBonusSeconds(0,90,3),1.5);
  assert.equal(calculateDirectionBonusSeconds(0,180,3),0);
  assert.equal(calculateDirectionBonusSeconds(null,0,3),0);
});

test('direction bonus is calculated only from usable heading and is zero when stale', () => {
  assert.equal(calculateCaptainEdgeDirectionBonus(heading({headingDegrees:0}),0,now),3);
  assert.equal(calculateCaptainEdgeDirectionBonus(heading({headingUpdatedAt:new Date(now.getTime()-31_000)}),0,now),0);
});

test('Google encoded polyline decodes and returns first meaningful initial bearing', () => {
  // Known two-point Google example: (38.5,-120.2) -> (40.7,-120.95) -> (43.252,-126.453)
  const encoded = '_p~iF~ps|U_ulLnnqC_mqNvxq`@';
  const points = decodeGoogleEncodedPolyline(encoded);
  assert.equal(points.length,3);
  const bearing = initialBearingFromEncodedPolyline(encoded);
  assert.ok(bearing > 340 && bearing < 350, `expected NW initial bearing, got ${bearing}`);
});

test('duplicate leading polyline points are skipped and malformed data returns no usable bearing by throwing', () => {
  const encoded = encodePolyline([[38.5,-120.2],[38.5,-120.2],[40.7,-120.95]]);
  assert.ok(Number.isFinite(initialBearingFromEncodedPolyline(encoded)));
  assert.throws(() => decodeGoogleEncodedPolyline('!'));
});

test('a valid road ETA remains eligible with a zero direction bonus and ETA remains primary', () => {
  const assigned = scoreAndAssignCaptainBatch({
    jobs:[{id:'j1'}], captains:[{id:'fast'},{id:'slow'}],
    roadEtaSeconds:[[30,34]], directionBonusSeconds:[[0,3]],
  });
  assert.deepEqual(assigned,[{jobId:'j1',captainId:'fast'}]);
  const directionBreaksTieOnly = scoreAndAssignCaptainBatch({
    jobs:[{id:'j1'}], captains:[{id:'aligned'},{id:'opposite'}],
    roadEtaSeconds:[[30,30]], directionBonusSeconds:[[3,0]],
  });
  assert.deepEqual(directionBreaksTieOnly,[{jobId:'j1',captainId:'aligned'}]);
  const invalidRoute = scoreAndAssignCaptainBatch({
    jobs:[{id:'j1'}], captains:[{id:'faked'}], roadEtaSeconds:[[null]], directionBonusSeconds:[[3]],
  });
  assert.deepEqual(invalidRoute,[null]);
});
