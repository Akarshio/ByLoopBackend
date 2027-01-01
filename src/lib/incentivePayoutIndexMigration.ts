export type PayoutIndexDescription = {
  name?: string;
  key?: Record<string, number>;
  unique?: boolean;
  sparse?: boolean;
  partialFilterExpression?: Record<string, unknown>;
  expireAfterSeconds?: number;
  collation?: unknown;
  hidden?: boolean;
};

function containsRewardId(index: PayoutIndexDescription) {
  return Object.prototype.hasOwnProperty.call(index.key ?? {}, "rewardId");
}

function isCanonicalPartialRewardIdIndex(index: PayoutIndexDescription) {
  const entries = Object.entries(index.key ?? {});
  return index.name === "rewardId_1"
    && entries.length === 1 && entries[0]?.[0] === "rewardId" && entries[0]?.[1] === 1
    && index.unique === true && index.sparse !== true
    && JSON.stringify(index.partialFilterExpression ?? {}) === JSON.stringify({ rewardId: { $type: "objectId" } })
    && index.expireAfterSeconds == null && index.collation == null && index.hidden !== true;
}

function isExactLegacyRewardIdIndex(index: PayoutIndexDescription) {
  const entries = Object.entries(index.key ?? {});
  return index.name === "rewardId_1"
    && entries.length === 1 && entries[0]?.[0] === "rewardId" && entries[0]?.[1] === 1
    && index.unique === true && index.sparse !== true
    && index.partialFilterExpression == null && index.expireAfterSeconds == null
    && index.collation == null && index.hidden !== true;
}

/**
 * Validate every existing index containing rewardId before any destructive
 * operation. The only supported existing definition is the canonical partial
 * unique ascending index. The only automatically replaceable legacy definition
 * is the exact plain unique rewardId_1 index. Unknown single-field and every
 * compound rewardId index fail closed and are never dropped automatically.
 */
export function planIncentivePayoutIndexMigration(indexes: PayoutIndexDescription[]) {
  const rewardRows = indexes.filter(containsRewardId);
  const canonicalRows = rewardRows.filter(isCanonicalPartialRewardIdIndex);
  if (canonicalRows.length > 1) throw new Error("Multiple canonical partial unique rewardId indexes exist; manual index review is required");

  const dropIndexNames: string[] = [];
  for (const index of rewardRows) {
    if (isCanonicalPartialRewardIdIndex(index)) continue;
    if (isExactLegacyRewardIdIndex(index) && index.name) {
      dropIndexNames.push(index.name);
      continue;
    }
    const keys = Object.entries(index.key ?? {}).map(([key, direction]) => `${key}:${direction}`).join(", ");
    throw new Error(`Unsupported IncentivePayout index containing rewardId (${index.name ?? "unnamed"}; ${keys || "unknown key"}); refusing destructive migration. Inspect and migrate this index manually.`);
  }
  return { dropIndexNames };
}
