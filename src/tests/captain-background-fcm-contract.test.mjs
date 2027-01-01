import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';

const source = await readFile(new URL('../services/captain-dispatch-v2.service.ts', import.meta.url), 'utf8');

test('Captain offer FCM is data-only for native background dispatch handling', () => {
  const start = source.indexOf('messaging.sendEachForMulticast({');
  assert.notEqual(start, -1);
  const end = source.indexOf('});', start);
  const payload = source.slice(start, end);
  assert.match(payload, /data:\s*\{\s*type:\s*"CAPTAIN_DISPATCH_OFFER"/);
  assert.match(payload, /android:\s*\{[^}]*priority:\s*"high"/s);
  assert.match(payload, /collapseKey:\s*"captain_dispatch_offer"/);
  assert.match(payload, /apns:\s*\{[^}]*"apns-priority":\s*"10"/s);
  assert.match(payload, /aps:\s*\{\s*alert:\s*\{/);
  assert.doesNotMatch(payload, /\bnotification\s*:/);
});
