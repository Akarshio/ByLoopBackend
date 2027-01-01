export type RequestedCartLine = { menuItemId: string; quantity: number; instructions?: string; options?: string[] };

const normalize = (value: unknown) => String(value ?? "").normalize("NFKC").trim().toLocaleLowerCase();

/**
 * Maps a complete cart to another outlet only when every product and selected
 * option has one unambiguous exact-name match. We never infer equivalence from
 * price, category, description, or fuzzy string similarity.
 */
export function mapRequestedCartToOutlet(input: {
  requestedItems: RequestedCartLine[];
  sourceMenuItems: any[];
  targetMenuItems: any[];
}): RequestedCartLine[] | null {
  const sourceById = new Map(input.sourceMenuItems.map((item) => [String(item._id), item]));
  const targetByName = new Map<string, any[]>();
  for (const item of input.targetMenuItems) {
    if (item.available === false) continue;
    const key = normalize(item.name);
    if (!key) continue;
    const list = targetByName.get(key) ?? [];
    list.push(item);
    targetByName.set(key, list);
  }

  const mapped: RequestedCartLine[] = [];
  for (const requested of input.requestedItems) {
    const source = sourceById.get(String(requested.menuItemId));
    if (!source) return null;
    const targetMatches = targetByName.get(normalize(source.name)) ?? [];
    if (targetMatches.length !== 1) return null;
    const target = targetMatches[0];
    const mappedOptions: string[] = [];
    for (const selectedReference of requested.options ?? []) {
      const sourceOption = (source.options ?? []).find((option: any) => option.active !== false && (String(option._id ?? "") === String(selectedReference) || normalize(option.name) === normalize(selectedReference)));
      if (!sourceOption) return null;
      const matches = (target.options ?? []).filter((option: any) => option.active !== false && normalize(option.name) === normalize(sourceOption.name));
      if (matches.length !== 1) return null;
      mappedOptions.push(String(matches[0]._id ?? matches[0].name));
    }
    mapped.push({
      menuItemId: String(target._id),
      quantity: requested.quantity,
      ...(requested.instructions ? { instructions: requested.instructions } : {}),
      ...(mappedOptions.length ? { options: mappedOptions } : {}),
    });
  }
  return mapped;
}


export type OutletFulfilmentCandidate = {
  outletId: string;
  rangeStatus: "SERVICEABLE" | "UNLOCK_REQUIRED" | "CHECK_REQUIRED" | "OUT_OF_RANGE" | string;
  distanceKm: number | null;
};

/** Normal-range outlets always win over extended-range outlets. Ties use distance, then stable outlet ID. */
export function compareOutletFulfilmentCandidates(a: OutletFulfilmentCandidate, b: OutletFulfilmentCandidate): number {
  const priority = (status: string) => status === "SERVICEABLE" ? 0 : status === "UNLOCK_REQUIRED" ? 1 : status === "CHECK_REQUIRED" ? 2 : 3;
  return priority(a.rangeStatus) - priority(b.rangeStatus)
    || (a.distanceKm ?? Number.MAX_SAFE_INTEGER) - (b.distanceKm ?? Number.MAX_SAFE_INTEGER)
    || String(a.outletId).localeCompare(String(b.outletId));
}

export type QuotedFoodOrderItem = {
  menuItemId: unknown; name: string; quantity: number; unitPricePaise: number; totalPricePaise: number;
  options?: Array<{ menuOptionId?: unknown; name: string; pricePaise: number }>;
};

/**
 * Check that a reviewed menu quote still matches the current outlet catalogue.
 * It never substitutes changed prices/options: callers must request a fresh quote.
 */
export function validateQuotedMenuSnapshot(input: {
  quotedItems: QuotedFoodOrderItem[];
  currentMenuItems: any[];
  outletId: string;
  restaurantId: string;
}): { valid: boolean; reason?: string } {
  const byId = new Map(input.currentMenuItems.map((item) => [String(item._id), item]));
  const distinctIds = new Set(input.quotedItems.map((item) => String(item.menuItemId)));
  if (byId.size !== distinctIds.size) return { valid: false, reason: "MENU_ITEM_MISSING_OR_UNAVAILABLE" };

  for (const quoted of input.quotedItems) {
    const current = byId.get(String(quoted.menuItemId));
    if (!current || current.available === false) return { valid: false, reason: "MENU_ITEM_MISSING_OR_UNAVAILABLE" };
    if (String(current.outletId) !== input.outletId || String(current.restaurantId) !== input.restaurantId) return { valid: false, reason: "MENU_ITEM_ATTRIBUTION_CHANGED" };
    if (normalize(current.name) !== normalize(quoted.name)) return { valid: false, reason: "MENU_ITEM_NAME_CHANGED" };

    const quotedOptions = quoted.options ?? [];
    let optionsTotalPaise = 0;
    for (const option of quotedOptions) {
      const currentOption = (current.options ?? []).find((candidate: any) => {
        if (option.menuOptionId != null) return String(candidate._id ?? "") === String(option.menuOptionId);
        return normalize(candidate.name) === normalize(option.name);
      });
      if (!currentOption || currentOption.active === false) return { valid: false, reason: "MENU_OPTION_MISSING_OR_UNAVAILABLE" };
      if (normalize(currentOption.name) !== normalize(option.name) || Number(currentOption.pricePaise ?? 0) !== Number(option.pricePaise)) {
        return { valid: false, reason: "MENU_OPTION_PRICE_OR_NAME_CHANGED" };
      }
      optionsTotalPaise += Number(currentOption.pricePaise ?? 0);
    }
    const expectedUnitPrice = Number(current.pricePaise) + optionsTotalPaise;
    if (expectedUnitPrice !== Number(quoted.unitPricePaise) || expectedUnitPrice * Number(quoted.quantity) !== Number(quoted.totalPricePaise)) {
      return { valid: false, reason: "MENU_ITEM_PRICE_CHANGED" };
    }
  }
  return { valid: true };
}


/** Group outlet documents before ranking/pagination so a multi-outlet restaurant has one card. */
export function groupOutletsByRestaurant<T extends { restaurantId: unknown }>(outlets: T[]): Map<string, T[]> {
  const grouped = new Map<string, T[]>();
  for (const outlet of outlets) {
    const key = String(outlet.restaurantId);
    const rows = grouped.get(key) ?? [];
    rows.push(outlet);
    grouped.set(key, rows);
  }
  return grouped;
}

/** Stable pagination helper; callers must pass restaurant-level rows, never outlet rows. */
export function paginateRankedRestaurants<T>(input: { rows: T[]; compare: (a: T, b: T) => number; page?: number; limit?: number }) {
  const page = Math.max(1, Math.trunc(Number(input.page ?? 1)));
  const limit = Math.max(1, Math.min(100, Math.trunc(Number(input.limit ?? 20))));
  const ordered = [...input.rows].sort(input.compare);
  const total = ordered.length;
  return { total, page, limit, totalPages: Math.ceil(total / limit), data: ordered.slice((page - 1) * limit, page * limit) };
}
