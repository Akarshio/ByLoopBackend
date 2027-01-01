import test from "node:test";
import assert from "node:assert/strict";
import { classifyDurableWorkerHealth } from "../services/durable-worker-health-policy.ts";

const now = 1_800_000_000_000;
test("durable worker health distinguishes healthy, stale, stopped and unknown", () => {
  assert.equal(classifyDurableWorkerHealth({status:"RUNNING",heartbeatAt:now}, now), "healthy");
  assert.equal(classifyDurableWorkerHealth({status:"RUNNING",heartbeatAt:now-46_000}, now), "stale");
  assert.equal(classifyDurableWorkerHealth({status:"STOPPED",heartbeatAt:now}, now), "stopped");
  assert.equal(classifyDurableWorkerHealth(null, now), "unknown");
  assert.equal(classifyDurableWorkerHealth({status:"RUNNING",heartbeatAt:now+10_000}, now), "unknown");
});

test("durable worker health accepts Date instances from MongoDB lean results", () => {
  assert.equal(classifyDurableWorkerHealth({status:"RUNNING",heartbeatAt:new Date(now)}, now), "healthy");
});

import { buildDurableWorkerIdentity } from "../services/durable-worker-identity-policy.ts";
import { classifyDurableWorkerFleetHealth, DURABLE_WORKER_HEALTH_POLICY } from "../services/durable-worker-health-policy.ts";

test("worker identities remain unique across instances sharing the same Cloud Run revision and PID", () => {
  const base = { service:"byloop-worker", revision:"rev-123", processId:42 };
  const first = buildDurableWorkerIdentity({...base, instanceNonce:"instance-a"});
  const second = buildDurableWorkerIdentity({...base, instanceNonce:"instance-b"});
  assert.notEqual(first, second);
  assert.match(first, /instance-a$/);
  assert.throws(() => buildDurableWorkerIdentity({...base, instanceNonce:""}));
});

test("worker health marks an alive but stalled idle worker unhealthy", () => {
  const stalled = {status:"RUNNING", heartbeatAt:now, lastSuccessfulCycleAt:now-DURABLE_WORKER_HEALTH_POLICY.idleCycleMaxAgeMs-1};
  assert.equal(classifyDurableWorkerHealth(stalled, now), "stale");
});

test("worker health tolerates a normal bounded long-running operation but detects a stuck operation", () => {
  const recentOperation = {status:"RUNNING", heartbeatAt:now, activeOperationStartedAt:now-60_000, lastSuccessfulCycleAt:now-60_000};
  const stuckOperation = {...recentOperation, activeOperationStartedAt:now-DURABLE_WORKER_HEALTH_POLICY.activeOperationMaxAgeMs-1};
  assert.equal(classifyDurableWorkerHealth(recentOperation, now), "healthy");
  assert.equal(classifyDurableWorkerHealth(stuckOperation, now), "stale");
});

test("worker fleet health is not stopped when one of several instances shuts down", () => {
  const fleet = classifyDurableWorkerFleetHealth([
    {workerId:"worker-a", status:"STOPPED", heartbeatAt:now},
    {workerId:"worker-b", status:"RUNNING", heartbeatAt:now, lastSuccessfulCycleAt:now-1_000},
  ], now);
  assert.equal(fleet.status, "healthy");
  assert.equal(fleet.healthyCount, 1);
  assert.equal(fleet.stoppedCount, 1);
});

test("worker fleet health flags a live stalled instance even when another instance is healthy", () => {
  const fleet = classifyDurableWorkerFleetHealth([
    {workerId:"worker-a", status:"RUNNING", heartbeatAt:now, lastSuccessfulCycleAt:now},
    {workerId:"worker-b", status:"RUNNING", heartbeatAt:now, lastSuccessfulCycleAt:now-180_000},
  ], now);
  assert.equal(fleet.status, "stale");
  assert.equal(fleet.stalledCount, 1);
});
