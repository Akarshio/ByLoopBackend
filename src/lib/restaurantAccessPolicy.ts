export type RestaurantAccessActor = {
  role: "RESTAURANT_OWNER" | "RESTAURANT_MANAGER";
  restaurantWideAccess?: boolean;
  outletIds?: unknown[];
};

/** Only the Owner is restaurant-wide. Manager flags persisted by old Admin
 * tooling are deliberately ignored so no Manager can cross outlet boundaries. */
export function hasRestaurantWideAccess(actor: RestaurantAccessActor): boolean {
  return actor.role === "RESTAURANT_OWNER";
}

export function canAccessRestaurantOutlet(actor: RestaurantAccessActor, outletId: string, activeRestaurantOutletIds: string[] = []): boolean {
  if (hasRestaurantWideAccess(actor)) return activeRestaurantOutletIds.includes(String(outletId));
  return (actor.outletIds ?? []).some(id => String(id) === String(outletId)) && activeRestaurantOutletIds.includes(String(outletId));
}

export function syncOutletAssignment(outletIds: string[], outletId: string, active: boolean): string[] {
  const next = new Set(outletIds.map(String));
  if (active) next.add(String(outletId));
  else next.delete(String(outletId));
  return [...next].sort();
}
