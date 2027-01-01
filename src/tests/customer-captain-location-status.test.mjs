import test from "node:test";
import assert from "node:assert/strict";
import { getCustomerCaptainLocationStatus, sanitizeCustomerCaptainProfile } from "../services/customer-captain-location-status-policy.ts";

const now = 1_800_000_000_000;
test("customer Captain location status exposes only fresh valid coordinates as available", () => {
  assert.equal(getCustomerCaptainLocationStatus({coordinates:[72.6,22.3],locationUpdatedAt:now},now),"AVAILABLE");
  assert.equal(getCustomerCaptainLocationStatus({coordinates:[72.6,22.3],locationUpdatedAt:new Date(now)},now),"AVAILABLE");
});
test("missing, malformed, stale, future or out-of-range Captain locations are unavailable", () => {
  for (const snapshot of [null, undefined, {}, {coordinates:[72.6,22.3]},
    {coordinates:[72.6,22.3],locationUpdatedAt:now-120_001},
    {coordinates:[72.6,22.3],locationUpdatedAt:now+10_000},
    {coordinates:[181,22.3],locationUpdatedAt:now},
    {coordinates:[72.6,91],locationUpdatedAt:now},
    {coordinates:[NaN,22.3],locationUpdatedAt:now}]) {
    assert.equal(getCustomerCaptainLocationStatus(snapshot,now),"TEMPORARILY_UNAVAILABLE");
  }
});

test("Customer Captain profile removes exact GPS and all dispatch heading metadata", () => {
  const safe = sanitizeCustomerCaptainProfile({name:"Captain",photoUrl:"https://example.invalid/photo",phone:"123",location:{type:"Point",coordinates:[72.6,22.3]},locationUpdatedAt:new Date(now),headingDegrees:90,headingSpeedMps:3,headingAccuracyM:8,headingUpdatedAt:new Date(now)});
  assert.equal(safe.name,"Captain");
  assert.equal(safe.phone,"123");
  for (const key of ["location","locationUpdatedAt","headingDegrees","headingSpeedMps","headingAccuracyM","headingUpdatedAt"]) assert.equal(key in safe,false);
});
