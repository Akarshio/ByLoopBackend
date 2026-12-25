export type RideAdjustmentIndexDescription = {
  name?: string;
  key?: Record<string, number | string>;
  unique?: boolean;
  sparse?: boolean;
  partialFilterExpression?: unknown;
  collation?: unknown;
  hidden?: boolean;
};

function isSingleAscendingField(index: RideAdjustmentIndexDescription, field: string): boolean {
  const entries = Object.entries(index.key ?? {});
  return entries.length === 1 && entries[0]?.[0] === field && entries[0]?.[1] === 1;
}

function isExpectedStringPartialFilter(value: unknown): boolean {
  if (!value || typeof value !== "object") return false;
  const filter = value as Record<string, unknown>;
  const field = filter.idempotencyKey;
  return Boolean(field && typeof field === "object" && (field as Record<string, unknown>).$type === "string");
}

/**
 * Return only exact, standard legacy indexes that can safely be replaced by
 * the unique constraints declared by the current schema. Unknown/custom
 * indexes stop the migration instead of being dropped speculatively.
 */
export function planRideAdjustmentIndexMigration(indexes: RideAdjustmentIndexDescription[]): { dropIndexNames: string[] } {
  const dropIndexNames: string[] = [];

  const disputeIndexes = indexes.filter((index) => isSingleAscendingField(index, "disputeId"));
  const disputeUnique = disputeIndexes.filter((index) => index.unique === true && index.partialFilterExpression == null && index.sparse !== true && index.collation == null && index.hidden !== true);
  if (disputeUnique.length > 1) throw new Error("Multiple unique disputeId indexes exist; manual index review is required");
  for (const index of disputeIndexes) {
    if (index.unique === true && index.partialFilterExpression == null && index.sparse !== true && index.collation == null && index.hidden !== true) continue;
    if (index.name === "disputeId_1" && index.unique !== true && index.sparse !== true && index.partialFilterExpression == null && index.collation == null && index.hidden !== true) {
      dropIndexNames.push(index.name);
      continue;
    }
    throw new Error(`Custom or conflicting disputeId index ${index.name ?? "<unnamed>"} requires manual review`);
  }

  const idempotencyIndexes = indexes.filter((index) => isSingleAscendingField(index, "idempotencyKey"));
  const correctIdempotency = idempotencyIndexes.filter((index) => index.unique === true && isExpectedStringPartialFilter(index.partialFilterExpression) && index.sparse !== true && index.collation == null && index.hidden !== true);
  if (correctIdempotency.length > 1) throw new Error("Multiple unique idempotencyKey indexes exist; manual index review is required");
  for (const index of idempotencyIndexes) {
    if (index.unique === true && isExpectedStringPartialFilter(index.partialFilterExpression) && index.sparse !== true && index.collation == null && index.hidden !== true) continue;
    if (index.name === "idempotencyKey_1" && index.unique !== true && index.sparse !== true && index.partialFilterExpression == null && index.collation == null && index.hidden !== true) {
      dropIndexNames.push(index.name);
      continue;
    }
    throw new Error(`Custom or conflicting idempotencyKey index ${index.name ?? "<unnamed>"} requires manual review`);
  }

  return { dropIndexNames };
}
