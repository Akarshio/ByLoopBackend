export type DurableWorkerIdentityInput = {
  service?: string | null;
  revision?: string | null;
  processId: number;
  instanceNonce: string;
};

/** A process-unique identity. PID/revision alone can collide across Cloud Run instances. */
export function buildDurableWorkerIdentity(input: DurableWorkerIdentityInput): string {
  const service = String(input.service || "byloop-worker").replace(/[^a-zA-Z0-9_-]/g, "_");
  const revision = String(input.revision || "local").replace(/[^a-zA-Z0-9_-]/g, "_");
  const nonce = String(input.instanceNonce || "").trim();
  if (!Number.isSafeInteger(input.processId) || input.processId < 1 || !nonce) {
    throw new Error("A process ID and unique worker instance nonce are required");
  }
  return `${service}:${revision}:${input.processId}:${nonce}`;
}
