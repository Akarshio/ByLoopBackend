/**
 * Captain dispatch eligibility is an authoritative MongoDB generation.
 * Any lifecycle write that can change the Captain's right to receive new work
 * must advance it atomically so stale async GEO operations can be rejected.
 */
export const CAPTAIN_DISPATCH_ELIGIBILITY_PATHS = [
  "status",
  "isAvailable",
  "activeJobId",
  "dispatchReservation",
] as const;

function matchesEligibilityPath(path: string): boolean {
  return CAPTAIN_DISPATCH_ELIGIBILITY_PATHS.some((field) => path === field || path.startsWith(`${field}.`));
}

export function shouldIncrementCaptainDispatchEligibilityVersion(paths: Iterable<string>): boolean {
  for (const path of paths) if (matchesEligibilityPath(path)) return true;
  return false;
}

/** Add an atomic $inc when a Mongoose query update touches a dispatch gate. */
export function withCaptainDispatchEligibilityVersionIncrement(update: unknown): unknown {
  if (!update || typeof update !== "object" || Array.isArray(update)) return update;
  const source = update as Record<string, unknown>;
  const isOperatorUpdate = Object.keys(source).some((key) => key.startsWith("$"));
  const paths: string[] = [];
  if (isOperatorUpdate) {
    for (const [operator, value] of Object.entries(source)) {
      if (!operator.startsWith("$") || !value || typeof value !== "object" || Array.isArray(value)) continue;
      paths.push(...Object.keys(value as Record<string, unknown>));
    }
  } else {
    paths.push(...Object.keys(source));
  }
  if (!shouldIncrementCaptainDispatchEligibilityVersion(paths)) return update;

  const next: Record<string, any> = { ...source };
  if (!isOperatorUpdate) {
    // Convert replacement-style update objects into a $set so the generation
    // increment is part of the same atomic MongoDB update.
    delete next.dispatchEligibilityVersion;
    const replacementSet = { ...next };
    for (const key of Object.keys(next)) delete next[key];
    next.$set = replacementSet;
  }
  const set = next.$set && typeof next.$set === "object" ? { ...next.$set } : null;
  if (set && Object.prototype.hasOwnProperty.call(set, "dispatchEligibilityVersion")) {
    delete set.dispatchEligibilityVersion;
    next.$set = set;
  }
  const inc = next.$inc && typeof next.$inc === "object" ? { ...next.$inc } : {};
  const existingIncrement = Number(inc.dispatchEligibilityVersion ?? 0);
  inc.dispatchEligibilityVersion = (Number.isFinite(existingIncrement) ? existingIncrement : 0) + 1;
  next.$inc = inc;
  return next;
}
