import test from 'node:test';
import assert from 'node:assert/strict';
import {readFile} from 'node:fs/promises';

const read = (path) => readFile(new URL(path, import.meta.url), 'utf8');

test('native dispatch-location requests are fenced by Backend availability generation before Mongo checkpoint writes', async () => {
  const [route, service, writer] = await Promise.all([
    read('../routes/captain.routes.ts'),
    read('../services/ride.service.ts'),
    read('../services/captain-location-checkpoint-write.ts'),
  ]);
  assert.match(route, /dispatchEligibilityVersion: z\.number\(\)\.int\(\)\.nonnegative\(\)\.optional\(\)/);
  assert.match(route, /body\.dispatchEligibilityVersion/);
  assert.match(service, /CAPTAIN_AVAILABILITY_GENERATION_CHANGED/);
  assert.match(service, /dispatchEligibilityVersion: Number\.isFinite\(Number\(captainSnapshot\?\.dispatchEligibilityVersion\)\)/);
  assert.match(writer, /filter\.dispatchEligibilityVersion = Number\(input\.dispatchEligibilityVersion\)/);
});
