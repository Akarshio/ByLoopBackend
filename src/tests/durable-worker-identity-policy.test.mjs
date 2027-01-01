import test from "node:test";
import assert from "node:assert/strict";
import { buildDurableWorkerIdentity } from "../services/durable-worker-identity-policy.ts";

test("worker identities differ across instances sharing a revision and PID", () => {
  const base = { service: "byloop-worker", revision: "rev-1", processId: 42 };
  const first = buildDurableWorkerIdentity({ ...base, instanceNonce: "instance-a" });
  const second = buildDurableWorkerIdentity({ ...base, instanceNonce: "instance-b" });
  assert.notEqual(first, second);
  assert.throws(() => buildDurableWorkerIdentity({ ...base, instanceNonce: "" }));
});
