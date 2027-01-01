import { createHash } from "node:crypto";

export type FoodCartIdentity = { cartId: string; version: number; outletId: string | null; itemCount: number; state: "ACTIVE" | "CHECKOUT_PENDING" };
export type CartPricingIdentity = { cartId: string; cartVersion: number; outletId: string; addressId: string; couponCode?: string | null; expiresAt: Date | string; payablePaise: number; valid: boolean };

export function assertExpectedCartVersion(current: FoodCartIdentity, expected: { cartId: string; version: number }) {
  return current.cartId === expected.cartId && current.version === expected.version;
}
export function requiresCartReplacement(current: FoodCartIdentity, targetOutletId: string) {
  return current.itemCount > 0 && current.outletId !== targetOutletId;
}

export function cartMutationBlockReason(current: FoodCartIdentity, expected: { cartId: string; version: number }, targetOutletId: string, replaceDifferentOutlet: boolean) {
  if (!assertExpectedCartVersion(current, expected)) return "CART_VERSION_CONFLICT" as const;
  if (current.state !== "ACTIVE") return "CART_CHECKOUT_PENDING" as const;
  if (requiresCartReplacement(current, targetOutletId) && !replaceDifferentOutlet) return "CART_RESTAURANT_CONFLICT" as const;
  return null;
}
export function canCheckoutWithPricing(input: { cart: FoodCartIdentity; pricing: CartPricingIdentity | null; expected: { cartId: string; cartVersion: number; outletId: string; addressId: string; couponCode?: string | null }; now?: Date }) {
  const now = input.now ?? new Date();
  if (!input.pricing || !input.pricing.valid) return false;
  if (input.cart.state !== "ACTIVE" || input.cart.itemCount <= 0) return false;
  if (input.cart.cartId !== input.expected.cartId || input.cart.version !== input.expected.cartVersion) return false;
  if (input.pricing.cartId !== input.expected.cartId || input.pricing.cartVersion !== input.expected.cartVersion) return false;
  if (input.pricing.outletId !== input.expected.outletId || input.cart.outletId !== input.expected.outletId) return false;
  if (input.pricing.addressId !== input.expected.addressId) return false;
  if ((input.pricing.couponCode ?? "") !== (input.expected.couponCode ?? "")) return false;
  if (new Date(input.pricing.expiresAt).getTime() <= now.getTime()) return false;
  if (!Number.isSafeInteger(input.pricing.payablePaise) || input.pricing.payablePaise <= 0) return false;
  return true;
}


/**
 * Idempotency identity for a food checkout. All values come from the validated
 * request plus the authenticated customer; no client-supplied money or secrets
 * are included. Cart ID + revision binds the exact backend-owned item snapshot.
 */
export function buildFoodOrderRequestFingerprint(input: {
  customerId: string; cartId: string; cartVersion: number; quoteId: string; addressId: string;
  couponCode?: string | null; specialInstructions?: string | null;
  rangeUnlockAccepted?: boolean; rangeUnlockAcceptedFeePaise?: number | null;
  rangeUnlockAcceptedConfigVersion?: number | null; rangeUnlockAcceptedQuoteKey?: string | null;
  deliveryRangeQuoteKey?: string | null; paymentMethod?: string | null;
}) {
  const canonical = {
    customerId: String(input.customerId),
    cartId: String(input.cartId),
    cartVersion: Number(input.cartVersion),
    quoteId: String(input.quoteId),
    addressId: String(input.addressId),
    couponCode: String(input.couponCode ?? "").trim().toUpperCase(),
    specialInstructions: String(input.specialInstructions ?? "").slice(0, 500),
    paymentMethod: String(input.paymentMethod ?? "RAZORPAY").trim().toUpperCase(),
    rangeUnlockAccepted: input.rangeUnlockAccepted === true,
    rangeUnlockAcceptedFeePaise: input.rangeUnlockAcceptedFeePaise == null ? null : Number(input.rangeUnlockAcceptedFeePaise),
    rangeUnlockAcceptedConfigVersion: input.rangeUnlockAcceptedConfigVersion == null ? null : Number(input.rangeUnlockAcceptedConfigVersion),
    rangeUnlockAcceptedQuoteKey: input.rangeUnlockAcceptedQuoteKey == null ? null : String(input.rangeUnlockAcceptedQuoteKey),
    deliveryRangeQuoteKey: input.deliveryRangeQuoteKey == null ? null : String(input.deliveryRangeQuoteKey),
  };
  return createHash("sha256").update(JSON.stringify(canonical)).digest("hex");
}

/** A new cart may import a legacy device cart only during its first migration window. */
export function canAutoImportLegacyCart(input: {
  hasLegacyCart: boolean; serverItemCount: number; serverCartState: string;
  migrationConsumedAt?: string | Date | null; localMigrationConsumed?: boolean;
}) {
  return input.hasLegacyCart === true
    && input.serverItemCount === 0
    && input.serverCartState === "ACTIVE"
    && !input.migrationConsumedAt
    && input.localMigrationConsumed !== true;
}
