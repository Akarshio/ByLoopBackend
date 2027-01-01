import crypto from "node:crypto";
import mongoose from "mongoose";
import { inTransaction } from "../lib/transaction.js";
import { HttpError } from "../lib/errors.js";
import { cartMutationBlockReason, requiresCartReplacement } from "../lib/foodCartPolicy.js";
import { ActiveFoodCart, CheckoutQuote, FoodCartMutation, MenuItem, Restaurant, RestaurantOutlet } from "../models/index.js";

export type CartLineInput = { menuItemId: string; quantity: number; instructions?: string; options?: string[] };
const idOf = (value: unknown) => String(value ?? "");
const asLines = (items: CartLineInput[]) => items.map((item) => ({
  menuItemId: idOf(item.menuItemId), quantity: Number(item.quantity),
  instructions: String(item.instructions ?? "").slice(0, 300),
  options: (item.options ?? []).map(String),
}));

export async function getOrCreateActiveFoodCart(customerId: string) {
  try {
    const cart = await ActiveFoodCart.findOneAndUpdate(
      { customerId },
      { $setOnInsert: { customerId, cartId: crypto.randomUUID(), restaurantId: null, outletId: null, items: [], version: 0, state: "ACTIVE" } },
      { upsert: true, new: true, setDefaultsOnInsert: true },
    );
    if (!cart) throw new HttpError(500, "Unable to create the active cart", "CART_UNAVAILABLE");
    return cart;
  } catch (error: any) {
    if (error?.code !== 11000) throw error;
    const winner = await ActiveFoodCart.findOne({ customerId });
    if (!winner) throw error;
    return winner;
  }
}

export async function getActiveFoodCartDto(customerId: string) {
  const cart = await getOrCreateActiveFoodCart(customerId);
  const ids = cart.items.map((item: any) => item.menuItemId);
  const [menuRows, outlet, restaurant] = await Promise.all([
    ids.length && cart.outletId ? MenuItem.find({ _id: { $in: ids }, outletId: cart.outletId, restaurantId: cart.restaurantId }).lean() : Promise.resolve([]),
    cart.outletId ? RestaurantOutlet.findById(cart.outletId).lean() : Promise.resolve(null),
    cart.restaurantId ? Restaurant.findById(cart.restaurantId).select("name").lean() : Promise.resolve(null),
  ]);
  const menuById = new Map((menuRows as any[]).map((item: any) => [String(item._id), item]));
  const items = cart.items.map((line: any) => {
    const menu: any = menuById.get(String(line.menuItemId));
    const selectedOptions = (line.options ?? []).map(String);
    const optionRows = (menu?.options ?? []).filter((option: any) => selectedOptions.includes(String(option._id)));
    const optionTotal = optionRows.reduce((sum: number, option: any) => sum + Number(option.pricePaise ?? 0), 0);
    const unitPricePaise = menu ? Number(menu.pricePaise ?? 0) + optionTotal : 0;
    return {
      menuItemId: String(line.menuItemId), name: String(menu?.name ?? "Unavailable item"), quantity: Number(line.quantity),
      unitPricePaise, totalPricePaise: unitPricePaise * Number(line.quantity), instructions: String(line.instructions ?? ""),
      options: selectedOptions, selectedOptionNames: optionRows.map((option: any) => String(option.name ?? "")),
      imageUrl: menu?.imageUrl ?? null, description: String(menu?.description ?? ""), veg: Boolean(menu?.veg),
      available: Boolean(menu && menu.available !== false && optionRows.length === selectedOptions.length),
    };
  });
  return {
    customerId: idOf(cart.customerId), cartId: cart.cartId, version: Number(cart.version), state: cart.state,
    restaurantId: idOf(cart.restaurantId) || null, outletId: idOf(cart.outletId) || null,
    restaurantName: (restaurant as any)?.name ?? null, outletName: (outlet as any)?.name ?? null,
    outletAddress: (outlet as any)?.address ?? null, items, itemCount: items.reduce((sum: number, item: any) => sum + item.quantity, 0),
    legacyCartMigrationConsumedAt: cart.legacyCartMigrationConsumedAt ?? null,
    updatedAt: cart.updatedAt,
  };
}

export async function getActiveFoodCartForQuote(input: { customerId: string; cartId: string; cartVersion: number }) {
  const cart = await ActiveFoodCart.findOne({ customerId: input.customerId, cartId: input.cartId });
  if (!cart) throw new HttpError(409, "Your active cart changed. Refresh it before checkout.", "CART_VERSION_CONFLICT");
  if (Number(cart.version) !== Number(input.cartVersion)) throw new HttpError(409, "Your cart was changed on another screen or device. Refresh the cart and review it again.", "CART_VERSION_CONFLICT", { currentCartVersion: Number(cart.version) });
  if (cart.state !== "ACTIVE") throw new HttpError(409, "This cart is already being checked out. Complete or resolve that payment before changing it.", "CART_CHECKOUT_PENDING");
  if (!cart.items.length || !cart.outletId) throw new HttpError(400, "Add at least one item before checkout.", "EMPTY_CART");
  return { cart, items: cart.items.map((line: any) => ({ menuItemId: String(line.menuItemId), quantity: Number(line.quantity), instructions: String(line.instructions ?? ""), options: (line.options ?? []).map(String) })), outletId: String(cart.outletId) };
}

async function validateOutletAndLines(input: { outletId: string; items: CartLineInput[]; session: mongoose.ClientSession }) {
  const outlet = await RestaurantOutlet.findById(input.outletId).session(input.session);
  // Clearing must remain possible even when a previously selected outlet has
  // closed or been deleted. Emptying the cart never needs outlet availability.
  if (!input.items.length) return { outlet, restaurant: null, items: [] as any[] };
  if (!outlet) throw new HttpError(404, "Restaurant outlet not found.", "OUTLET_UNAVAILABLE");
  if (!outlet.active || !outlet.deliveryEnabled || !outlet.acceptingOrders) throw new HttpError(409, "This restaurant outlet is currently unavailable for delivery.", "RESTAURANT_UNAVAILABLE");
  const restaurant = await Restaurant.findOne({ _id: outlet.restaurantId, active: true }).session(input.session);
  if (!restaurant) throw new HttpError(409, "This restaurant is currently unavailable.", "RESTAURANT_UNAVAILABLE");
  if (input.items.length > 30) throw new HttpError(400, "A cart can contain at most 30 different products.", "CART_LINE_LIMIT");
  const ids = input.items.map((item) => item.menuItemId);
  if (new Set(ids).size !== ids.length) throw new HttpError(400, "A product may appear only once in the cart. Update its quantity instead.", "DUPLICATE_CART_ITEM");
  const rows = await MenuItem.find({ _id: { $in: ids }, outletId: outlet._id, restaurantId: outlet.restaurantId, available: true }).session(input.session).lean();
  const byId = new Map((rows as any[]).map((row: any) => [String(row._id), row]));
  if (rows.length !== ids.length) throw new HttpError(409, "One or more products are unavailable at this outlet.", "ITEM_UNAVAILABLE", { affectedMenuItemIds: ids.filter((id) => !byId.has(id)) });
  const items = input.items.map((line) => {
    if (!Number.isInteger(line.quantity) || line.quantity < 1 || line.quantity > 50) throw new HttpError(400, "Item quantity must be between 1 and 50.", "INVALID_QUANTITY", { menuItemId: line.menuItemId });
    const menu: any = byId.get(line.menuItemId);
    const optionIds = [...new Set((line.options ?? []).map(String))];
    if (optionIds.length !== (line.options ?? []).length) throw new HttpError(400, "Duplicate product options are not allowed.", "DUPLICATE_MENU_OPTION", { menuItemId: line.menuItemId });
    const options = optionIds.map((optionId) => (menu.options ?? []).find((option: any) => String(option._id) === optionId && option.active !== false));
    if (options.some((option: any) => !option)) throw new HttpError(409, `One or more options for ${menu.name} are no longer available.`, "MENU_OPTION_UNAVAILABLE", { menuItemId: line.menuItemId });
    return { menuItemId: menu._id, quantity: line.quantity, instructions: String(line.instructions ?? "").slice(0, 300), options: optionIds };
  });
  return { outlet, restaurant, items };
}

/** Full-snapshot mutation protected by an optimistic version check and an idempotency record in one transaction. */
export async function replaceActiveFoodCart(input: {
  customerId: string; outletId: string; items: CartLineInput[]; expectedCartId: string; expectedVersion: number;
  idempotencyKey: string; replaceDifferentOutlet?: boolean;
}) {
  const key = String(input.idempotencyKey ?? "").trim();
  if (key.length < 8 || key.length > 120) throw new HttpError(400, "A valid Idempotency-Key header is required.", "IDEMPOTENCY_KEY_REQUIRED");
  const cart = await getOrCreateActiveFoodCart(input.customerId);
  const normalizedItems = asLines(input.items);
  const requestFingerprint = crypto.createHash("sha256").update(JSON.stringify({
    cartId: input.expectedCartId, version: input.expectedVersion, outletId: input.outletId,
    replaceDifferentOutlet: input.replaceDifferentOutlet === true, items: normalizedItems,
  })).digest("hex");
  try {
    await inTransaction(async (session) => {
      const prior = await FoodCartMutation.findOne({ customerId: input.customerId, idempotencyKey: key }).session(session);
      if (prior) {
        if (prior.requestFingerprint !== requestFingerprint) throw new HttpError(409, "This Idempotency-Key was already used for a different cart change.", "IDEMPOTENCY_KEY_REUSED");
        return;
      }
      const current = await ActiveFoodCart.findOne({ _id: cart._id, customerId: input.customerId }).session(session);
      if (!current) throw new HttpError(409, "Your active cart could not be found. Fetch it and try again.", "CART_VERSION_CONFLICT");
      const identity = { cartId: current.cartId, version: Number(current.version), outletId: current.outletId ? String(current.outletId) : null, itemCount: current.items.length, state: current.state };
      const blockReason = cartMutationBlockReason(identity, { cartId: input.expectedCartId, version: Number(input.expectedVersion) }, input.outletId, input.replaceDifferentOutlet === true);
      if (blockReason === "CART_VERSION_CONFLICT") throw new HttpError(409, "Your cart changed on another screen or device. Fetch the latest cart and try again.", blockReason, { currentCartId: current.cartId, currentCartVersion: Number(current.version) });
      if (blockReason === "CART_CHECKOUT_PENDING") throw new HttpError(409, "This cart is locked while checkout is being processed.", blockReason);
      const differentOutlet = requiresCartReplacement(identity, input.outletId);
      if (blockReason === "CART_RESTAURANT_CONFLICT") {
        throw new HttpError(409, "Your cart already contains items from another restaurant outlet. Confirm Replace Cart before continuing.", blockReason, { currentOutletId: String(current.outletId), targetOutletId: input.outletId, cartVersion: Number(current.version) });
      }
      const validated = await validateOutletAndLines({ outletId: input.outletId, items: normalizedItems, session });
      const targetOutletId = validated.items.length ? validated.outlet!._id : null;
      const targetRestaurantId = validated.items.length ? validated.restaurant!._id : null;
      const updated = await ActiveFoodCart.findOneAndUpdate(
        { _id: current._id, customerId: input.customerId, cartId: input.expectedCartId, version: input.expectedVersion, state: "ACTIVE" },
        { $set: { outletId: targetOutletId, restaurantId: targetRestaurantId, items: validated.items }, $inc: { version: 1 } },
        { new: true, session },
      );
      if (!updated) throw new HttpError(409, "Your cart changed while this update was being saved. Refresh it and try again.", "CART_VERSION_CONFLICT");
      await FoodCartMutation.create([{ customerId: input.customerId, idempotencyKey: key, cartId: updated.cartId, requestFingerprint, appliedVersion: updated.version, operation: differentOutlet ? "REPLACE" : "SNAPSHOT" }], { session });
    });
  } catch (error: any) {
    if (error?.code === 11000) {
      const prior = await FoodCartMutation.findOne({ customerId: input.customerId, idempotencyKey: key });
      if (!prior) throw error;
      if (prior.requestFingerprint !== requestFingerprint) throw new HttpError(409, "This Idempotency-Key was already used for a different cart change.", "IDEMPOTENCY_KEY_REUSED");
    } else throw error;
  }
  return getActiveFoodCartDto(input.customerId);
}

export function buildFoodPricingFingerprint(quote: any, cart: { cartId: string; version: number; outletId: string; addressId: string; couponCode?: string }) {
  const canonical = {
    cartId: cart.cartId, cartVersion: Number(cart.version), outletId: String(quote.outlet._id), addressId: cart.addressId,
    couponCode: String(cart.couponCode ?? "").trim().toUpperCase(), couponId: quote.coupon ? String(quote.coupon._id) : null,
    items: quote.items.map((item: any) => ({ menuItemId: String(item.menuItemId), quantity: Number(item.quantity), unitPricePaise: Number(item.unitPricePaise), totalPricePaise: Number(item.totalPricePaise), options: (item.options ?? []).map((option: any) => ({ menuOptionId: option.menuOptionId == null ? null : String(option.menuOptionId), pricePaise: Number(option.pricePaise), name: String(option.name) })) })),
    subtotalPaise: Number(quote.subtotalPaise), discountPaise: Number(quote.discountPaise), deliveryPaise: Number(quote.pricing.customerDeliveryChargePaise),
    rangeUnlockFeePaise: Number(quote.rangeUnlockFeePaise), payablePaise: Number(quote.payablePaise), pricingVersion: Number(quote.pricing.version),
    rangeUnlockQuoteKey: String(quote.rangeUnlockQuoteKey),
  };
  return crypto.createHash("sha256").update(JSON.stringify(canonical)).digest("hex");
}

export async function getValidCheckoutQuote(input: { customerId: string; quoteId: string; cartId: string; cartVersion: number; outletId: string; addressId: string; couponCode?: string }) {
  const quote = await CheckoutQuote.findOne({ quoteId: input.quoteId, customerId: input.customerId, cartId: input.cartId, cartVersion: input.cartVersion, outletId: input.outletId, addressId: input.addressId, consumedAt: null, expiresAt: { $gt: new Date() } });
  if (!quote) throw new HttpError(409, "Your price quote has expired or no longer matches the current cart. Recalculate the bill before checkout.", "PRICING_QUOTE_STALE");
  if (String(quote.couponCode ?? "") !== String(input.couponCode ?? "")) throw new HttpError(409, "The coupon changed after this price quote was calculated.", "PRICING_QUOTE_STALE");
  return quote;
}
