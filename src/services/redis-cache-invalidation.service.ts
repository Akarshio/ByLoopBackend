import { redisService } from "./redis.service.js";

const CATALOGUE_SOURCE_KEY = "restaurant-catalogue:source:v1";
const CATALOGUE_CATEGORIES_KEY = "restaurant-catalogue:categories:v1";
const GLOBAL_MENU_CATEGORIES_KEY = "menu:categories:global:v1";

export interface RedisDeleteClient {
  del(...keys: string[]): Promise<boolean>;
  isEnabled?(): boolean;
}

export interface CacheInvalidationDependencies {
  warn?: (message: string) => void;
  warningIntervalMs?: number;
  now?: () => number;
}

/**
 * Exact-key invalidation only. No Redis SCAN or unbounded key deletion.
 * Cache invalidation is best-effort after the MongoDB write has committed:
 * failure is reported, never thrown back into or used to roll back business writes.
 */
export function createRedisCacheInvalidators(
  redis: RedisDeleteClient,
  dependencies: CacheInvalidationDependencies = {},
) {
  const warn = dependencies.warn ?? ((message: string) => console.warn(message));
  const warningIntervalMs = dependencies.warningIntervalMs ?? 30_000;
  const now = dependencies.now ?? Date.now;
  let lastWarningAt = 0;

  async function invalidate(operation: string, keys: string[]): Promise<boolean> {
    // Redis-disabled mode is intentional: skip invalidation silently because
    // no catalogue cache can have been populated by this process.
    if (redis.isEnabled && !redis.isEnabled()) return false;
    try {
      const deleted = await redis.del(...keys);
      if (deleted) return true;
    } catch {
      // Redis is an optimization; committed MongoDB state remains authoritative.
    }
    const current = now();
    if (current - lastWarningAt >= warningIntervalMs) {
      lastWarningAt = current;
      warn(`[REDIS] ${operation} invalidation failed; short cache TTL remains the fallback`);
    }
    return false;
  }

  const invalidateRestaurantCatalogueCache = () => invalidate("restaurant_catalogue", [
    CATALOGUE_SOURCE_KEY,
    CATALOGUE_CATEGORIES_KEY,
    GLOBAL_MENU_CATEGORIES_KEY,
  ]);

  const invalidateRestaurantProfileCache = () => invalidate("restaurant_profile", [
    CATALOGUE_SOURCE_KEY,
    CATALOGUE_CATEGORIES_KEY,
    GLOBAL_MENU_CATEGORIES_KEY,
  ]);

  const invalidateOutletCache = (outletId: string, restaurantId?: string) => {
    const keys = [CATALOGUE_SOURCE_KEY, CATALOGUE_CATEGORIES_KEY, `outlet:${outletId}:menu:v1`];
    if (restaurantId) keys.push(`restaurant:${restaurantId}:outlets:v1`);
    return invalidate("outlet", keys);
  };

  const invalidateMenuCategoriesCache = (outletId?: string) => {
    const keys = [GLOBAL_MENU_CATEGORIES_KEY, CATALOGUE_CATEGORIES_KEY];
    if (outletId) keys.push(`outlet:${outletId}:menu:v1`);
    return invalidate("menu_categories", keys);
  };

  const invalidateMenuItemCache = (outletId: string) =>
    invalidate("menu_item", [`outlet:${outletId}:menu:v1`]);

  return {
    invalidateRestaurantCatalogueCache,
    invalidateRestaurantProfileCache,
    invalidateOutletCache,
    invalidateMenuCategoriesCache,
    invalidateMenuItemCache,
    // Named write-path helpers make the required invalidation intent explicit
    // and allow credential-free runtime tests for each business mutation path.
    invalidateRestaurantProfileWriteCache: (outletId: string, restaurantId: string) =>
      invalidateOutletCache(outletId, restaurantId),
    invalidateOutletAvailabilityCache: (outletId: string, restaurantId: string) =>
      invalidateOutletCache(outletId, restaurantId),
    invalidateRestaurantActivationCache: () => invalidateRestaurantCatalogueCache(),
    invalidateOutletActivationCache: (outletId: string, restaurantId: string) =>
      invalidateOutletCache(outletId, restaurantId),
    invalidateMenuCategoryWriteCache: (outletId: string) =>
      invalidateMenuCategoriesCache(outletId),
    invalidateMenuItemWriteCache: (outletId: string) =>
      invalidateMenuItemCache(outletId),
  };
}

const invalidators = createRedisCacheInvalidators(redisService);
export const invalidateRestaurantCatalogueCache = invalidators.invalidateRestaurantCatalogueCache;
export const invalidateRestaurantProfileCache = invalidators.invalidateRestaurantProfileCache;
export const invalidateOutletCache = invalidators.invalidateOutletCache;
export const invalidateMenuCategoriesCache = invalidators.invalidateMenuCategoriesCache;
export const invalidateMenuItemCache = invalidators.invalidateMenuItemCache;
export const invalidateRestaurantProfileWriteCache = invalidators.invalidateRestaurantProfileWriteCache;
export const invalidateOutletAvailabilityCache = invalidators.invalidateOutletAvailabilityCache;
export const invalidateRestaurantActivationCache = invalidators.invalidateRestaurantActivationCache;
export const invalidateOutletActivationCache = invalidators.invalidateOutletActivationCache;
export const invalidateMenuCategoryWriteCache = invalidators.invalidateMenuCategoryWriteCache;
export const invalidateMenuItemWriteCache = invalidators.invalidateMenuItemWriteCache;

export const redisCatalogueCacheKeys = {
  source: CATALOGUE_SOURCE_KEY,
  categories: CATALOGUE_CATEGORIES_KEY,
  globalMenuCategories: GLOBAL_MENU_CATEGORIES_KEY,
} as const;
