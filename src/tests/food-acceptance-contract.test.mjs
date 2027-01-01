import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";

const routes = await readFile(new URL("../routes/order.routes.ts", import.meta.url), "utf8");
const model = await readFile(new URL("../models/index.ts", import.meta.url), "utf8");

test("Restaurant final acceptance requires a selected bounded preparation duration and idempotency key", () => {
  assert.match(routes, /preparationTimeMinutes:\s*z\.number\(\)\.int\(\)\.min\(1\)\.max\(240\)/);
  assert.match(routes, /idempotencyKey:\s*z\.string\(\)\.min\(8\)\.max\(120\)/);
});

test("Order transitions to ACCEPTED atomically with the server confirmation timestamp", () => {
  assert.match(routes, /orderStatus:\s*"PLACED",\s*preparationConfirmedAt:\s*null/);
  assert.match(routes, /orderStatus:\s*"ACCEPTED",\s*acceptedBy:\s*staff\._id,\s*acceptedAt:\s*now,\s*preparationTimeMinutes:\s*body\.preparationTimeMinutes/);
  assert.match(routes, /preparationConfirmedAt:\s*now/);
});

test("Per-order preparation fields do not replace MenuItem preparation configuration", () => {
  assert.match(model, /preparationTimeMinutes:\s*\{ type: Number, default: null \}/);
  assert.match(model, /preparationAcceptanceKey/);
});

test("ETA retries include the active ready-to-pickup delivery-job stage and terminal states are excluded", () => {
  assert.match(routes, /FOOD_ETA_REFRESHABLE_ORDER_STATUSES/);
  assert.match(routes, /orderStatus:\s*\{ \$in: \[\.\.\.FOOD_ETA_REFRESHABLE_ORDER_STATUSES\] \}/);
  assert.match(routes, /"DELIVERY_JOB_CREATED"/);
  assert.match(model, /orderStatus: \{ type: String, enum: \[.*"DELIVERY_JOB_CREATED".*"FAILED"/);
});

test("ETA refresh writes separate ETA route fields and does not reprice checkout snapshots", async () => {
  const repository = await readFile(new URL("../services/foodEtaRefresh.repository.ts", import.meta.url), "utf8");
  assert.match(repository, /foodEtaRouteDistanceMeters/);
  assert.match(repository, /foodEtaRouteDurationSeconds/);
  assert.match(repository, /foodEtaRevision/);
  assert.doesNotMatch(repository, /foodRouteDistanceMeters|foodRouteDurationSeconds|pricingSnapshot|rangeUnlockFeePaise/);
  assert.match(repository, /orderStatus:\s*expectedStatus/);
});
