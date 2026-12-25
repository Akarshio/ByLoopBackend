export type MongoIndexDescription = {
  name?: string;
  key?: Record<string, number | string>;
  expireAfterSeconds?: number;
  unique?: boolean;
  sparse?: boolean;
  partialFilterExpression?: unknown;
  collation?: unknown;
  hidden?: boolean;
};

export type RideQuoteTtlMigrationPlan = {
  dropIndexNames: string[];
  createTtlIndex: boolean;
  expectedTtlSeconds: number;
};

function isExactExpiresAtAscending(index: MongoIndexDescription): boolean {
  const entries = Object.entries(index.key ?? {});
  return entries.length === 1 && entries[0]?.[0] === "expiresAt" && entries[0]?.[1] === 1;
}

/**
 * Only the plain, non-unique, non-sparse, non-partial expiresAt_1 index created
 * by the old field-level `index: true` declaration is safe to replace. Any
 * custom index with the same key shape is left untouched and requires review.
 */
export function planRideQuoteTtlIndexMigration(
  indexes: MongoIndexDescription[],
  expectedTtlSeconds = 2_592_000,
): RideQuoteTtlMigrationPlan {
  if (!Number.isInteger(expectedTtlSeconds) || expectedTtlSeconds < 0) {
    throw new Error("Expected RideQuote TTL must be a non-negative integer");
  }

  const matching = indexes.filter(isExactExpiresAtAscending);
  const ttl = matching.filter((index) => index.expireAfterSeconds != null);
  const nonStandardTtl = ttl.filter((index) => index.name !== "expiresAt_1" || index.unique === true || index.sparse === true || index.partialFilterExpression != null || index.collation != null || index.hidden === true);
  if (nonStandardTtl.length) {
    throw new Error(`RideQuote has a custom/non-standard expiresAt TTL index that requires manual review: ${nonStandardTtl.map((index) => index.name ?? "<unnamed>").join(", ")}`);
  }
  const wrongTtl = ttl.filter((index) => Number(index.expireAfterSeconds) !== expectedTtlSeconds);
  if (wrongTtl.length) {
    throw new Error(`RideQuote expiresAt TTL differs from the approved ${expectedTtlSeconds}-second policy: ${wrongTtl.map((index) => `${index.name ?? "<unnamed>"}:${index.expireAfterSeconds}`).join(", ")}`);
  }
  if (ttl.length > 1) {
    throw new Error("RideQuote has more than one expiresAt TTL index; manual index review is required");
  }

  const normal = matching.filter((index) => index.expireAfterSeconds == null);
  const unsafe = normal.filter((index) =>
    index.name !== "expiresAt_1" || index.unique === true || index.sparse === true ||
    index.partialFilterExpression != null || index.collation != null || index.hidden === true,
  );
  if (unsafe.length) {
    throw new Error(`RideQuote has a custom/non-standard expiresAt index that will not be dropped automatically: ${unsafe.map((index) => index.name ?? "<unnamed>").join(", ")}`);
  }

  return {
    dropIndexNames: normal.map((index) => index.name!).filter(Boolean),
    createTtlIndex: ttl.length === 0,
    expectedTtlSeconds,
  };
}
