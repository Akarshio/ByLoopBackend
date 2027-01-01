import crypto from "node:crypto";
import { inTransaction } from "../lib/transaction.js";
import { HttpError } from "../lib/errors.js";
import { validateCoordinate } from "../lib/distance.js";
import { hashOtp, secureCode, encryptSensitive } from "../lib/crypto.js";
import { ActiveFoodCart, CheckoutQuote, Coupon, CouponReservation, CustomerAddress, DeliveryJob, DurableJob, FoodOrder, MenuItem, Payment, Restaurant, RestaurantOutlet, RestaurantLedgerEntry, ServiceabilitySettings } from "../models/index.js";
import { getActivePricing, quoteFoodPricing } from "./pricing.service.js";
import { createGatewayOrder, reconcilePendingGatewayPayment } from "./razorpay.service.js";
import { insertOrderAlertEvent } from "./orderAlert.service.js";
import { mayReleaseCouponReservation, mayExpireUnpaidCouponReservation } from "./policies.js";
import { getEffectiveRangeUnlockConfiguration, recordRangeUnlockFeeCollection } from "./rangeUnlock.service.js";
import { buildOutletFoodDeliveryRangeQuoteKey, evaluateOutletFoodDeliveryRange } from "./foodDeliveryRange.service.js";
import { compareOutletFulfilmentCandidates, mapRequestedCartToOutlet, validateQuotedMenuSnapshot } from "../lib/restaurantOutletCartPolicy.js";
import { buildFoodPricingFingerprint, getValidCheckoutQuote } from "./cart.service.js";
import { buildFoodOrderRequestFingerprint } from "../lib/foodCartPolicy.js";

const createOrderNumber = () => `BL-${new Date().toISOString().slice(2, 10).replace(/-/g, "")}-${crypto.randomBytes(3).toString("hex").toUpperCase()}`;

export async function quoteFoodOrder(input: { customerId: string; outletId: string; addressId: string; items: Array<{ menuItemId: string; quantity: number; instructions?: string; options?: string[] }>; couponCode?: string }) {
  const [address, sourceOutlet, activePricing, serviceability, rangeConfig] = await Promise.all([
    CustomerAddress.findOne({ _id: input.addressId, customerId: input.customerId }),
    RestaurantOutlet.findById(input.outletId),
    getActivePricing(),
    ServiceabilitySettings.findOne({ active: true }).sort({ version: -1 }).lean(),
    getEffectiveRangeUnlockConfiguration(),
  ]);
  if (!address) throw new HttpError(404, "Saved delivery address not found", "ADDRESS_NOT_FOUND");
  if (!sourceOutlet) throw new HttpError(422, "The selected outlet is no longer available", "OUTLET_UNAVAILABLE");
  const restaurant = await Restaurant.findOne({ _id: sourceOutlet.restaurantId, active: true });
  if (!restaurant) throw new HttpError(422, "Restaurant is not active", "RESTAURANT_UNAVAILABLE");

  const customerLocation = validateCoordinate({ latitude: address.latitude, longitude: address.longitude }, "saved address");
  const uniqueIds = [...new Set(input.items.map((item) => item.menuItemId))];
  if (!uniqueIds.length) throw new HttpError(400, "Add at least one menu item", "EMPTY_CART");
  const sourceMenuItems = await MenuItem.find({ _id: { $in: uniqueIds }, outletId: sourceOutlet._id, restaurantId: restaurant._id }).lean();
  if (sourceMenuItems.length !== uniqueIds.length) throw new HttpError(409, "One or more cart items are no longer associated with the selected restaurant outlet", "ITEM_UNAVAILABLE");
  const unlockConfig = { enabled: Boolean(rangeConfig.enabled), feePaise: Number(rangeConfig.feePaise ?? 1000), extendedMaxRadiusKm: rangeConfig.extendedMaxRadiusKm == null ? null : Number(rangeConfig.extendedMaxRadiusKm) };

  const evaluateCandidate = (candidate: any) => evaluateOutletFoodDeliveryRange({
    outlet: candidate, destination: customerLocation, pricing: activePricing,
    serviceabilityMaxRadiusKm: serviceability?.maxDeliveryRadiusKm ?? null,
    unlockConfig,
  });
  const operationalOutlets = await RestaurantOutlet.find({
    restaurantId: restaurant._id, active: true, deliveryEnabled: true, acceptingOrders: true,
  }).lean();
  const candidateOutlets = [sourceOutlet, ...operationalOutlets.filter((row: any) => String(row._id) !== String(sourceOutlet._id))];
  type RequestedFoodOrderItem = typeof input.items[number];
  type CandidateRow = { outlet: typeof sourceOutlet | (typeof operationalOutlets)[number]; decision: Awaited<ReturnType<typeof evaluateCandidate>>; items: RequestedFoodOrderItem[] };
  const candidateRows: CandidateRow[] = [];
  for (const candidate of candidateOutlets) {
    if (!candidate.active || !candidate.deliveryEnabled || !candidate.acceptingOrders) continue;
    let decision: any;
    try { decision = await evaluateCandidate(candidate); } catch (error) { if (String((error as any)?.code ?? "").includes("FOOD_ROUTE")) throw error; continue; }
    if (!decision || decision.blocked || !["SERVICEABLE", "UNLOCK_REQUIRED"].includes(decision.status)) continue;

    let candidateItems = input.items;
    if (String(candidate._id) !== String(sourceOutlet._id)) {
      const targetMenuItems = await MenuItem.find({ outletId: candidate._id, restaurantId: restaurant._id, available: true }).lean();
      const mapped = mapRequestedCartToOutlet({ requestedItems: input.items, sourceMenuItems, targetMenuItems });
      if (!mapped) continue;
      candidateItems = mapped;
    } else {
      const sourceById = new Map(sourceMenuItems.map((item: any) => [String(item._id), item]));
      const available = input.items.every((item) => sourceById.get(String(item.menuItemId))?.available !== false);
      if (!available) continue;
    }
    candidateRows.push({ outlet: candidate, decision, items: candidateItems });
  }
  candidateRows.sort((a, b) => compareOutletFulfilmentCandidates(
    { outletId: String(a.outlet._id), rangeStatus: a.decision.status, distanceKm: a.decision.distanceKm },
    { outletId: String(b.outlet._id), rangeStatus: b.decision.status, distanceKm: b.decision.distanceKm },
  ));
  const best = candidateRows[0];
  if (!best) {
    let sourceRange: any = null;
    try { sourceRange = await evaluateCandidate(sourceOutlet); } catch (error) { throw error; }
    if (sourceRange?.blocked) throw new HttpError(422, "This restaurant has no outlet that can deliver to the selected address", "OUT_OF_RANGE", { distanceKm: Number(sourceRange.distanceKm.toFixed(3)), maxDeliveryRadiusKm: sourceRange.normalMaxRadiusKm, extendedMaxDeliveryRadiusKm: sourceRange.extendedMaxRadiusKm });
    throw new HttpError(409, "No active outlet can fulfil the complete cart with currently available items and options", "ITEM_UNAVAILABLE");
  }

  let outlet: any = best.outlet;
  let requestedItems = best.items;
  let resolvedOutletSwitch: any = null;
  if (String(best.outlet._id) !== String(sourceOutlet._id)) {
    resolvedOutletSwitch = {
      restaurantId: String(restaurant._id), outletId: String(best.outlet._id), outletName: best.outlet.name, address: best.outlet.address,
      items: best.items,
    };
  }

  const rangeDecision = best.decision;
  if (!rangeDecision) throw new HttpError(422, "The selected outlet's delivery location is unavailable", "OUTLET_LOCATION_UNAVAILABLE");
  const { distanceKm, normalMaxRadiusKm, feePaise: rangeUnlockFeePaise } = rangeDecision;
  const rangeUnlockQuoteKey = buildOutletFoodDeliveryRangeQuoteKey({
    outlet, destination: customerLocation, pricing: activePricing,
    serviceabilityVersion: serviceability ? Number(serviceability.version) : null,
    rangeConfiguration: rangeConfig,
    decision: { distanceKm, normalMaxRadiusKm, extendedMaxRadiusKm: rangeDecision.extendedMaxRadiusKm, status: rangeDecision.status, feePaise: rangeUnlockFeePaise },
  });
  if (rangeDecision.blocked) throw new HttpError(422, "This restaurant outlet is outside the permitted delivery range", "OUT_OF_RANGE", { distanceKm: Number(distanceKm.toFixed(3)), maxDeliveryRadiusKm: normalMaxRadiusKm, extendedMaxDeliveryRadiusKm: rangeDecision.extendedMaxRadiusKm });

  const resolvedUniqueIds = [...new Set(requestedItems.map((item) => item.menuItemId))];
  const menuItems = await MenuItem.find({ _id: { $in: resolvedUniqueIds }, outletId: outlet._id, available: true }).lean();
  if (menuItems.length !== resolvedUniqueIds.length) throw new HttpError(409, "One or more items are unavailable at the selected outlet", "ITEM_UNAVAILABLE");
  const menuById = new Map(menuItems.map((item: any) => [String(item._id), item]));
  const items = requestedItems.map((requested) => {
    if (!Number.isInteger(requested.quantity) || requested.quantity < 1 || requested.quantity > 50) throw new HttpError(400, "Item quantity must be between 1 and 50", "INVALID_QUANTITY");
    const menu: any = menuById.get(String(requested.menuItemId));
    const selectedOptions = (requested.options ?? []).map((reference) => {
      const option = (menu.options ?? []).find((x: any) => x.active !== false && (String(x._id ?? "") === String(reference) || x.name === reference));
      if (!option) throw new HttpError(400, `Option '${reference}' is not available for ${menu.name}`, "INVALID_MENU_OPTION");
      return { menuOptionId: option._id ?? null, name: option.name, pricePaise: Number(option.pricePaise ?? 0) };
    });
    if (new Set(selectedOptions.map((x) => String(x.menuOptionId ?? x.name))).size !== selectedOptions.length) throw new HttpError(400, `Duplicate option selected for ${menu.name}`, "DUPLICATE_MENU_OPTION");
    const unitPricePaise = Number(menu.pricePaise) + selectedOptions.reduce((sum, option) => sum + option.pricePaise, 0);
    return { menuItemId: menu._id, name: menu.name, quantity: requested.quantity, unitPricePaise, totalPricePaise: unitPricePaise * requested.quantity, instructions: String(requested.instructions ?? "").slice(0, 300), options: selectedOptions };
  });
  const subtotalPaise = items.reduce((sum, item) => sum + item.totalPricePaise, 0);
  let discountPaise = 0;
  let coupon: any = null;
  if (input.couponCode) {
    coupon = await Coupon.findOne({ code: input.couponCode.trim().toUpperCase(), active: true });
    if (!coupon || (coupon.startsAt && coupon.startsAt > new Date()) || (coupon.endsAt && coupon.endsAt < new Date()) || (coupon.usageLimit != null && Number(coupon.usedCount ?? 0) + Number(coupon.reservedCount ?? 0) >= coupon.usageLimit)) throw new HttpError(422, "Coupon is not available", "COUPON_INVALID");
    if (subtotalPaise < coupon.minCartPaise) throw new HttpError(422, "Cart value does not meet the coupon minimum", "COUPON_MINIMUM_NOT_MET");
    discountPaise = coupon.discountType === "FLAT" ? Number(coupon.value) : Math.round(subtotalPaise * Number(coupon.value) / 100);
    if (coupon.maxDiscountPaise != null) discountPaise = Math.min(discountPaise, Number(coupon.maxDiscountPaise));
    discountPaise = Math.min(discountPaise, subtotalPaise);
  }
  const pricingDistanceKm = Math.min(distanceKm, normalMaxRadiusKm);
  const pricing = await quoteFoodPricing(pricingDistanceKm, subtotalPaise, { pricingConfig: activePricing, maxDeliveryRadiusKm: normalMaxRadiusKm });
  const payablePaise = subtotalPaise - discountPaise + pricing.customerDeliveryChargePaise + rangeUnlockFeePaise;
  if (payablePaise <= 0) throw new HttpError(422, "The payable amount must be greater than zero", "INVALID_ORDER_TOTAL");
  const discountFundingSource = coupon ? (coupon.discountFundingSource ?? "PLATFORM") : "NONE";
  const restaurantFundedDiscountPaise = discountFundingSource === "RESTAURANT" ? discountPaise : 0;
  const outletSwitch = resolvedOutletSwitch ? {
    ...resolvedOutletSwitch,
    cartItems: items.map((item: any) => ({ menuItemId: String(item.menuItemId), name: item.name, quantity: item.quantity, unitPricePaise: item.unitPricePaise, instructions: item.instructions, options: item.options.map((option: any) => String(option.menuOptionId ?? option.name)), selectedOptionNames: item.options.map((option: any) => option.name) })),
  } : null;
  return { address, outlet, restaurant, distanceKm, normalMaxRadiusKm, serviceabilityVersion: serviceability ? Number(serviceability.version) : null, rangeConfig, rangeUnlockQuoteKey, rangeUnlockRequired: rangeDecision.eligibleForUnlock, rangeUnlockFeePaise, pricing, pricingDistanceKm, items, subtotalPaise, discountPaise, discountFundingSource, restaurantFundedDiscountPaise, coupon, payablePaise, outletSwitch };
}

async function legacyCheckoutRequestMatches(prior: any, input: { customerId: string; cartId: string; cartVersion: number; quoteId: string; addressId: string; paymentMethod?: string; couponCode?: string; specialInstructions?: string; rangeUnlockAccepted?: boolean; rangeUnlockAcceptedFeePaise?: number; rangeUnlockAcceptedConfigVersion?: number; rangeUnlockAcceptedQuoteKey?: string; deliveryRangeQuoteKey?: string }, session?: any) {
  const addressMatches = prior.checkoutAddressId
    ? String(prior.checkoutAddressId) === String(input.addressId)
    : await (async () => {
      const addressQuery = CustomerAddress.findOne({ _id: input.addressId, customerId: input.customerId });
      if (session) addressQuery.session(session);
      const address = await addressQuery.lean();
      const snapshot = prior.customerAddressSnapshot ?? {};
      return Boolean(address)
        && String(address!.label ?? "") === String(snapshot.label ?? "")
        && String(address!.addressLine ?? "") === String(snapshot.addressLine ?? "")
        && String(address!.contactName ?? "") === String(snapshot.contactName ?? "")
        && String(address!.contactPhone ?? "") === String(snapshot.contactPhone ?? "")
        && Number(address!.latitude) === Number(snapshot.latitude)
        && Number(address!.longitude) === Number(snapshot.longitude);
    })();
  return addressMatches
    && String(prior.customerId) === String(input.customerId)
    && String(prior.cartId ?? "") === String(input.cartId)
    && Number(prior.cartVersion) === Number(input.cartVersion)
    && String(prior.checkoutQuoteId ?? "") === String(input.quoteId)
    && String(prior.paymentMethod ?? "RAZORPAY").trim().toUpperCase() === String(input.paymentMethod ?? "RAZORPAY").trim().toUpperCase()
    && String(prior.couponCode ?? "").trim().toUpperCase() === String(input.couponCode ?? "").trim().toUpperCase()
    && String(prior.specialInstructions ?? "") === String(input.specialInstructions ?? "").slice(0, 500)
    && Boolean(prior.rangeUnlockAcceptedAt) === (input.rangeUnlockAccepted === true)
    && (input.rangeUnlockAccepted !== true || (
      Number(prior.rangeUnlockAcceptedFeePaise ?? 0) === Number(input.rangeUnlockAcceptedFeePaise ?? -1)
      && Number(prior.rangeUnlockAcceptedConfigurationVersion ?? 0) === Number(input.rangeUnlockAcceptedConfigVersion ?? -1)
      && String(prior.rangeUnlockQuoteKey ?? "") === String(input.rangeUnlockAcceptedQuoteKey ?? "")
    ))
    && (!input.deliveryRangeQuoteKey || String(prior.rangeUnlockQuoteKey ?? "") === String(input.deliveryRangeQuoteKey));
}

export async function createFoodOrder(input: { customerId: string; cartId: string; cartVersion: number; quoteId: string; addressId: string; paymentMethod?: string; couponCode?: string; specialInstructions?: string; rangeUnlockAccepted?: boolean; rangeUnlockAcceptedFeePaise?: number; rangeUnlockAcceptedConfigVersion?: number; rangeUnlockAcceptedQuoteKey?: string; deliveryRangeQuoteKey?: string; idempotencyKey: string }) {
  const idem = input.idempotencyKey.trim();
  if (idem.length < 8 || idem.length > 120) throw new HttpError(400, "A valid Idempotency-Key header is required", "IDEMPOTENCY_KEY_REQUIRED");
  const paymentMethod = String(input.paymentMethod ?? "RAZORPAY").trim().toUpperCase();
  const requestFingerprint = buildFoodOrderRequestFingerprint({ ...input, paymentMethod });
  const prior = await FoodOrder.findOne({ customerId: input.customerId, idempotencyKey: idem }).select("+requestFingerprint");
  if (prior) {
    if (prior.requestFingerprint) {
      if (prior.requestFingerprint !== requestFingerprint) throw new HttpError(409, "This Idempotency-Key was already used for a different checkout request.", "IDEMPOTENCY_KEY_REUSED");
    } else {
      // Backward compatibility for orders created before request fingerprints
      // were persisted. The quote ID binds the original address and pricing.
      if (!(await legacyCheckoutRequestMatches(prior, input))) throw new HttpError(409, "This Idempotency-Key belongs to a different checkout request.", "IDEMPOTENCY_KEY_REUSED");
      prior.requestFingerprint = requestFingerprint;
      await prior.save();
    }
    const payment = prior.paymentId ? await Payment.findById(prior.paymentId) : null;
    const gateway = payment && ["CREATED", "PENDING"].includes(String(payment.status)) && prior.orderStatus === "PAYMENT_PENDING"
      ? await createGatewayOrder(String(payment._id), payment.amountPaise, prior.orderNumber, { orderId: String(prior._id), orderNumber: prior.orderNumber })
      : null;
    // requestFingerprint is intentionally select:false. Reload with the default
    // projection after matching so the internal idempotency digest is not
    // exposed in the customer-facing order payload.
    const publicOrder = await FoodOrder.findById(prior._id);
    if (!publicOrder) throw new HttpError(500, "Unable to retrieve existing order", "ORDER_CREATION_FAILED");
    return { order: publicOrder, payment: payment ? await Payment.findById(payment._id) : null, gateway, reused: true };
  }
  // The current food-order contract supports Razorpay only. Include the field
  // in the fingerprint first so reusing an existing key with a different
  // method always produces IDEMPOTENCY_KEY_REUSED above instead of being
  // silently normalized back to Razorpay.
  if (paymentMethod !== "RAZORPAY") {
    throw new HttpError(422, "This food checkout payment method is not supported.", "PAYMENT_METHOD_NOT_SUPPORTED");
  }
  const cartBeforeCheckout = await ActiveFoodCart.findOne({ customerId: input.customerId });
  if (cartBeforeCheckout?.state === "CHECKOUT_PENDING") {
    throw new HttpError(409, "A previous checkout is still awaiting payment confirmation. Resume or resolve it before starting another checkout.", "CHECKOUT_RECOVERY_REQUIRED", { orderId: cartBeforeCheckout.checkoutOrderId ? String(cartBeforeCheckout.checkoutOrderId) : null });
  }
  const activeCart = await ActiveFoodCart.findOne({ customerId: input.customerId, cartId: input.cartId, version: input.cartVersion, state: "ACTIVE" });
  if (!activeCart || !activeCart.outletId || !activeCart.items.length) throw new HttpError(409, "Your active cart changed. Refresh it and recalculate checkout.", "CART_VERSION_CONFLICT");
  const quoteRecord = await getValidCheckoutQuote({ customerId: input.customerId, quoteId: input.quoteId, cartId: input.cartId, cartVersion: input.cartVersion, outletId: String(activeCart.outletId), addressId: input.addressId, couponCode: input.couponCode });
  const trustedInput = { ...input, outletId: String(activeCart.outletId), items: activeCart.items.map((line: any) => ({ menuItemId: String(line.menuItemId), quantity: Number(line.quantity), instructions: String(line.instructions ?? ""), options: (line.options ?? []).map(String) })) };
  const quote = await quoteFoodOrder(trustedInput);
  if (quote.outletSwitch) {
    throw new HttpError(409, "A different outlet can fulfil the full cart. Review the new outlet and pricing before continuing.", "OUTLET_SWITCH_CONFIRMATION_REQUIRED", { outletSwitch: quote.outletSwitch });
  }
  if (String(quote.outlet._id) !== String(trustedInput.outletId)) throw new HttpError(409, "Selected outlet changed. Refresh checkout.", "OUTLET_SWITCH_CONFIRMATION_REQUIRED");
  const currentFingerprint = buildFoodPricingFingerprint(quote, { cartId: input.cartId, version: input.cartVersion, outletId: String(activeCart.outletId), addressId: input.addressId, couponCode: input.couponCode });
  if (currentFingerprint !== quoteRecord.pricingFingerprint) throw new HttpError(409, "Prices, availability, delivery charges or coupon eligibility changed. Review the refreshed bill before placing the order.", "PRICING_QUOTE_STALE", { latestPayablePaise: quote.payablePaise, latestSubtotalPaise: quote.subtotalPaise, latestDiscountPaise: quote.discountPaise, latestDeliveryChargePaise: quote.pricing.customerDeliveryChargePaise, latestRangeUnlockFeePaise: quote.rangeUnlockFeePaise });
  // Bind delivery pricing and effective radius configuration to the exact
  // backend-issued quote reviewed by the customer before checkout.
  if (input.deliveryRangeQuoteKey && input.deliveryRangeQuoteKey !== quote.rangeUnlockQuoteKey) {
    throw new HttpError(409, "Delivery pricing or range configuration changed. Refresh checkout and review the updated total.", "RANGE_UNLOCK_CONFIRMATION_REQUIRED", {
      rangeUnlockFeePaise: quote.rangeUnlockFeePaise,
      rangeUnlockConfigVersion: Number(quote.rangeConfig.version ?? 0),
      rangeUnlockQuoteKey: quote.rangeUnlockQuoteKey,
    });
  }
  if (quote.rangeUnlockRequired) {
    const acceptedVersion = Number(input.rangeUnlockAcceptedConfigVersion ?? -1);
    const acceptedFee = Number(input.rangeUnlockAcceptedFeePaise ?? -1);
    const acceptedQuoteKey = String(input.rangeUnlockAcceptedQuoteKey ?? "");
    if (input.rangeUnlockAccepted !== true || acceptedVersion !== Number(quote.rangeConfig.version ?? 0) || acceptedFee !== quote.rangeUnlockFeePaise || acceptedQuoteKey !== quote.rangeUnlockQuoteKey) {
      throw new HttpError(409, "Confirm the current Unlock Range Fee before placing this order", "RANGE_UNLOCK_CONFIRMATION_REQUIRED", {
        rangeUnlockFeePaise: quote.rangeUnlockFeePaise, rangeUnlockConfigVersion: Number(quote.rangeConfig.version ?? 0), rangeUnlockQuoteKey: quote.rangeUnlockQuoteKey,
      });
    }
  }
  const pickupCode = crypto.randomInt(0, 10000).toString().padStart(4, "0");
  const pickupCodeHash = hashOtp(input.customerId, "FOOD_PICKUP", pickupCode);
  let orderId: any;
  let createdInThisRequest = true;
  try {
    const transactionResult = await inTransaction(async (session) => {
    const existing = await FoodOrder.findOne({ customerId: input.customerId, idempotencyKey: idem }).select("+requestFingerprint").session(session);
    if (existing) {
      const matches = existing.requestFingerprint
        ? existing.requestFingerprint === requestFingerprint
        : await legacyCheckoutRequestMatches(existing, input, session);
      if (!matches) throw new HttpError(409, "This Idempotency-Key was already used for a different checkout request.", "IDEMPOTENCY_KEY_REUSED");
      if (!existing.requestFingerprint) {
        existing.requestFingerprint = requestFingerprint;
        await existing.save({ session });
      }
      return { orderId: existing._id, reused: true };
    }
    const currentCart = await ActiveFoodCart.findOne({ customerId: input.customerId, cartId: input.cartId, version: input.cartVersion, state: "ACTIVE" }).session(session);
    if (!currentCart || String(currentCart.outletId) !== String(activeCart.outletId) || !currentCart.items.length) throw new HttpError(409, "Your cart changed while checkout was being submitted. Refresh and review the latest cart.", "CART_VERSION_CONFLICT");
    const currentCheckoutQuote = await CheckoutQuote.findOne({ quoteId: input.quoteId, customerId: input.customerId, cartId: input.cartId, cartVersion: input.cartVersion, outletId: activeCart.outletId, addressId: input.addressId, consumedAt: null, expiresAt: { $gt: new Date() } }).session(session);
    if (!currentCheckoutQuote || currentCheckoutQuote.pricingFingerprint !== currentFingerprint) throw new HttpError(409, "The checkout price quote expired or was already used. Recalculate the bill.", "PRICING_QUOTE_STALE");
    // Re-read all eligibility inputs inside the order transaction. An Admin or
    // outlet radius change racing checkout cannot create an order on a stale quote.
    const [currentAddress, currentOutlet, currentRestaurant, currentPricing, currentServiceability, currentRangeConfig] = await Promise.all([
      CustomerAddress.findOne({ _id: input.addressId, customerId: input.customerId }).session(session),
      RestaurantOutlet.findById(quote.outlet._id).session(session),
      Restaurant.findOne({ _id: quote.restaurant._id, active: true }).session(session),
      getActivePricing(new Date(), session),
      ServiceabilitySettings.findOne({ active: true }).sort({ version: -1 }).session(session).lean(),
      getEffectiveRangeUnlockConfiguration(new Date(), session),
    ]);
    if (!currentAddress || !currentOutlet || !currentRestaurant || !currentOutlet.active || !currentOutlet.deliveryEnabled || !currentOutlet.acceptingOrders || String(currentOutlet.restaurantId) !== String(currentRestaurant._id)) {
      throw new HttpError(409, "Selected outlet or delivery address changed. Refresh checkout.", "RANGE_UNLOCK_CONFIRMATION_REQUIRED");
    }
    const addressSnapshotChanged = String(currentAddress.label ?? "") !== String(quote.address.label ?? "")
      || String(currentAddress.addressLine ?? "") !== String(quote.address.addressLine ?? "")
      || String(currentAddress.contactName ?? "") !== String(quote.address.contactName ?? "")
      || String(currentAddress.contactPhone ?? "") !== String(quote.address.contactPhone ?? "")
      || Number(currentAddress.latitude) !== Number(quote.address.latitude)
      || Number(currentAddress.longitude) !== Number(quote.address.longitude);
    if (addressSnapshotChanged) {
      throw new HttpError(409, "Your saved delivery address changed after pricing. Review the address and recalculate the bill.", "PRICING_QUOTE_STALE");
    }
    const currentDestination = validateCoordinate({ latitude: currentAddress.latitude, longitude: currentAddress.longitude }, "saved address");
    const currentRangeDecision = await evaluateOutletFoodDeliveryRange({
      outlet: currentOutlet, destination: currentDestination, pricing: currentPricing,
      serviceabilityMaxRadiusKm: currentServiceability?.maxDeliveryRadiusKm ?? null,
      unlockConfig: { enabled: Boolean(currentRangeConfig.enabled), feePaise: Number(currentRangeConfig.feePaise ?? 1000), extendedMaxRadiusKm: currentRangeConfig.extendedMaxRadiusKm == null ? null : Number(currentRangeConfig.extendedMaxRadiusKm) },
    });
    if (currentRangeDecision.blocked) throw new HttpError(422, "This restaurant outlet is outside the permitted delivery range", "OUT_OF_RANGE", { distanceKm: Number(currentRangeDecision.distanceKm.toFixed(3)), maxDeliveryRadiusKm: currentRangeDecision.normalMaxRadiusKm, extendedMaxDeliveryRadiusKm: currentRangeConfig.extendedMaxRadiusKm ?? null });
    const currentQuoteKey = buildOutletFoodDeliveryRangeQuoteKey({
      outlet: currentOutlet, destination: currentDestination, pricing: currentPricing,
      serviceabilityVersion: currentServiceability ? Number(currentServiceability.version) : null,
      rangeConfiguration: currentRangeConfig,
      decision: { distanceKm: currentRangeDecision.distanceKm, normalMaxRadiusKm: currentRangeDecision.normalMaxRadiusKm, extendedMaxRadiusKm: currentRangeDecision.extendedMaxRadiusKm, status: currentRangeDecision.status, feePaise: currentRangeDecision.feePaise },
    });
    if (currentQuoteKey !== quote.rangeUnlockQuoteKey) {
      throw new HttpError(409, "Delivery eligibility or radius configuration changed. Refresh checkout and confirm the current Unlock Range Fee.", "RANGE_UNLOCK_CONFIRMATION_REQUIRED", { rangeUnlockQuoteKey: currentQuoteKey, rangeUnlockFeePaise: currentRangeDecision.feePaise, rangeUnlockConfigVersion: Number(currentRangeConfig.version ?? 0) });
    }
    const quotedMenuIds = [...new Set(quote.items.map((item: any) => String(item.menuItemId)))];
    const currentMenuItems = await MenuItem.find({
      _id: { $in: quotedMenuIds }, outletId: currentOutlet._id, restaurantId: currentRestaurant._id, available: true,
    }).session(session).lean();
    const menuSnapshot = validateQuotedMenuSnapshot({
      quotedItems: quote.items as any[], currentMenuItems, outletId: String(currentOutlet._id), restaurantId: String(currentRestaurant._id),
    });
    if (!menuSnapshot.valid) {
      throw new HttpError(409, "Menu availability, selected options or pricing changed. Refresh the cart and review the updated total before placing the order.", "RANGE_UNLOCK_CONFIRMATION_REQUIRED", { menuChangeReason: menuSnapshot.reason });
    }
    if (quote.coupon) {
      const currentCoupon = await Coupon.findById(quote.coupon._id).session(session);
      const couponNow = new Date();
      if (!currentCoupon || !currentCoupon.active
        || (currentCoupon.startsAt && currentCoupon.startsAt > couponNow)
        || (currentCoupon.endsAt && currentCoupon.endsAt < couponNow)
        || String(currentCoupon.code) !== String(quote.coupon.code)
        || String(currentCoupon.discountType) !== String(quote.coupon.discountType)
        || Number(currentCoupon.value) !== Number(quote.coupon.value)
        || Number(currentCoupon.minCartPaise ?? 0) !== Number(quote.coupon.minCartPaise ?? 0)
        || (currentCoupon.maxDiscountPaise == null ? null : Number(currentCoupon.maxDiscountPaise)) !== (quote.coupon.maxDiscountPaise == null ? null : Number(quote.coupon.maxDiscountPaise))
        || String(currentCoupon.discountFundingSource ?? "PLATFORM") !== String(quote.coupon.discountFundingSource ?? "PLATFORM")) {
        throw new HttpError(409, "Coupon eligibility or discount changed after pricing. Recalculate the bill.", "PRICING_QUOTE_STALE");
      }
      if (quote.subtotalPaise < Number(currentCoupon.minCartPaise ?? 0)) {
        throw new HttpError(409, "Cart value no longer meets the coupon minimum.", "PRICING_QUOTE_STALE");
      }
      let currentDiscountPaise = currentCoupon.discountType === "FLAT"
        ? Number(currentCoupon.value)
        : Math.round(quote.subtotalPaise * Number(currentCoupon.value) / 100);
      if (currentCoupon.maxDiscountPaise != null) currentDiscountPaise = Math.min(currentDiscountPaise, Number(currentCoupon.maxDiscountPaise));
      currentDiscountPaise = Math.min(currentDiscountPaise, quote.subtotalPaise);
      if (currentDiscountPaise !== Number(quote.discountPaise)
        || String(currentCoupon.discountFundingSource ?? "PLATFORM") !== String(quote.discountFundingSource ?? "PLATFORM")) {
        throw new HttpError(409, "Coupon discount changed after pricing. Recalculate the bill.", "PRICING_QUOTE_STALE");
      }
      const quotaFilter: any = {
        _id: currentCoupon._id, active: true, code: currentCoupon.code,
        discountType: currentCoupon.discountType, value: currentCoupon.value,
        minCartPaise: currentCoupon.minCartPaise, maxDiscountPaise: currentCoupon.maxDiscountPaise,
        discountFundingSource: currentCoupon.discountFundingSource,
        startsAt: currentCoupon.startsAt, endsAt: currentCoupon.endsAt, usageLimit: currentCoupon.usageLimit,
        usedCount: Number(currentCoupon.usedCount ?? 0), reservedCount: Number(currentCoupon.reservedCount ?? 0),
      };
      if (currentCoupon.usageLimit != null) {
        quotaFilter.$expr = { $lt: [{ $add: ["$usedCount", { $ifNull: ["$reservedCount", 0] }] }, currentCoupon.usageLimit] };
      }
      const reservation = await Coupon.updateOne(quotaFilter, { $inc: { reservedCount: 1 } }, { session });
      if (reservation.modifiedCount !== 1) throw new HttpError(409, "Coupon availability changed during checkout. Recalculate the bill.", "COUPON_LIMIT_REACHED");
    }
    const orderNumber = createOrderNumber();
    const created = await FoodOrder.create([{
      orderNumber, customerId: input.customerId, cartId: input.cartId, cartVersion: input.cartVersion, checkoutQuoteId: input.quoteId, checkoutAddressId: input.addressId, restaurantId: quote.restaurant._id, outletId: quote.outlet._id,
      outletSnapshot: { restaurantName: quote.restaurant.name, outletName: quote.outlet.name, address: quote.outlet.address, latitude: quote.outlet.latitude, longitude: quote.outlet.longitude },
      customerAddressSnapshot: { label: quote.address.label, addressLine: quote.address.addressLine, latitude: quote.address.latitude, longitude: quote.address.longitude, contactName: quote.address.contactName, contactPhone: quote.address.contactPhone },
      items: quote.items, specialInstructions: String(input.specialInstructions ?? "").slice(0, 500), couponCode: quote.coupon?.code ?? null,
      subtotalPaise: quote.subtotalPaise, discountPaise: quote.discountPaise, discountFundingSource: quote.discountFundingSource,
      restaurantFundedDiscountPaise: quote.restaurantFundedDiscountPaise, customerDeliveryChargePaise: quote.pricing.customerDeliveryChargePaise,
      rangeUnlockFeePaise: quote.rangeUnlockFeePaise, rangeUnlockConfigurationId: quote.rangeConfig._id ?? null, rangeUnlockConfigurationVersion: Number(quote.rangeConfig.version ?? 0),
      rangeUnlockExtendedMaxRadiusKm: quote.rangeConfig.extendedMaxRadiusKm ?? null, rangeUnlockDistanceKm: quote.rangeUnlockRequired ? quote.distanceKm : null, rangeUnlockAcceptedAt: quote.rangeUnlockRequired ? new Date() : null, rangeUnlockAcceptedFeePaise: quote.rangeUnlockRequired ? quote.rangeUnlockFeePaise : 0, rangeUnlockAcceptedConfigurationVersion: Number(quote.rangeConfig.version ?? 0), rangeUnlockQuoteKey: quote.rangeUnlockQuoteKey,
      rangeUnlockNormalMaxRadiusKm: quote.normalMaxRadiusKm, rangeUnlockPricingVersion: Number(quote.pricing.version), rangeUnlockServiceabilityVersion: quote.serviceabilityVersion,
      payablePaise: quote.payablePaise, parcelFarePaise: quote.pricing.parcelFarePaise, captainCollectionPaise: quote.pricing.captainCollectionPaise,
      parcelDistanceKm: currentRangeDecision.distanceKm, foodRouteDistanceMeters: currentRangeDecision.distanceMeters, foodRouteDurationSeconds: currentRangeDecision.route.durationSeconds, foodEtaUnavailable: true, pricingSnapshot: { ...quote.pricing, distancePricedKm: quote.pricingDistanceKm, rangeUnlockFeePaise: quote.rangeUnlockFeePaise, rangeUnlockConfigurationVersion: Number(quote.rangeConfig.version ?? 0), rangeUnlockQuoteKey: quote.rangeUnlockQuoteKey, normalMaxRadiusKm: quote.normalMaxRadiusKm, serviceabilityVersion: quote.serviceabilityVersion }, orderStatus: "PAYMENT_PENDING", paymentStatus: "PENDING", paymentMethod: "RAZORPAY",
      pickupCodeHash, pickupCodeEncrypted: encryptSensitive(pickupCode), idempotencyKey: idem, requestFingerprint,
    }], { session });
    const order = created[0];
    if (!order) throw new HttpError(500, "Food order could not be created", "ORDER_CREATION_FAILED");
    const paymentRows = await Payment.create([{
      ownerType: "FOOD_ORDER", ownerId: order._id, customerId: input.customerId, amountPaise: quote.payablePaise,
      idempotencyKey: `FOOD:${idem}`, status: "CREATED",
    }], { session });
    const payment = paymentRows[0];
    if (!payment) throw new HttpError(500, "Payment record could not be created", "PAYMENT_CREATION_FAILED");
    order.paymentId = payment._id;
    await order.save({ session });
    const cartLocked = await ActiveFoodCart.updateOne({ _id: currentCart._id, cartId: input.cartId, version: input.cartVersion, state: "ACTIVE" }, { $set: { state: "CHECKOUT_PENDING", checkoutOrderId: order._id, checkoutQuoteId: input.quoteId, checkoutIdempotencyKey: idem } }, { session });
    if (cartLocked.modifiedCount !== 1) throw new HttpError(409, "The cart was changed by another checkout request.", "CHECKOUT_CONFLICT");
    currentCheckoutQuote.consumedAt = new Date();
    await currentCheckoutQuote.save({ session });
    if (quote.coupon) {
      await CouponReservation.create([{
        couponId: quote.coupon._id, orderId: order._id, paymentId: payment._id,
        status: "RESERVED", expiresAt: new Date(Date.now() + 30 * 60_000),
      }], { session });
      await DurableJob.updateOne({ key: `coupon-reservation-recovery:${String(order._id)}` }, {
        $setOnInsert: { type: "RELEASE_COUPON_RESERVATION", key: `coupon-reservation-recovery:${String(order._id)}`,
          payload: { orderId: String(order._id) }, dueAt: new Date(Date.now() + 30 * 60_000), status: "PENDING" }
      }, { upsert: true, session });
    }
      return { orderId: order._id, reused: false };
    });
    orderId = transactionResult.orderId;
    createdInThisRequest = !transactionResult.reused;
  } catch (error: any) {
    if (error?.code !== 11000) throw error;
    const concurrentWinner = await FoodOrder.findOne({ customerId: input.customerId, idempotencyKey: idem }).select("+requestFingerprint");
    if (!concurrentWinner) throw error;
    const matches = concurrentWinner.requestFingerprint
      ? concurrentWinner.requestFingerprint === requestFingerprint
      : await legacyCheckoutRequestMatches(concurrentWinner, input);
    if (!matches) throw new HttpError(409, "This Idempotency-Key was already used for a different checkout request.", "IDEMPOTENCY_KEY_REUSED");
    if (!concurrentWinner.requestFingerprint) {
      concurrentWinner.requestFingerprint = requestFingerprint;
      await concurrentWinner.save();
    }
    orderId = concurrentWinner._id;
    createdInThisRequest = false;
  }

  const order = await FoodOrder.findById(orderId);
  if (!order) throw new HttpError(500, "Unable to retrieve created order", "ORDER_CREATION_FAILED");
  const payment = order.paymentId ? await Payment.findById(order.paymentId) : null;
  if (!payment) throw new HttpError(500, "Payment record was not created", "PAYMENT_CREATION_FAILED");
  let gateway = null;
  if (["CREATED", "PENDING"].includes(String(payment.status)) && order.orderStatus === "PAYMENT_PENDING") {
    try { gateway = await createGatewayOrder(String(payment._id), payment.amountPaise, order.orderNumber, { orderId: String(order._id), orderNumber: order.orderNumber }); }
    catch (error) {
    // Leave the order in PAYMENT_PENDING; it is not actionable at the restaurant until a verified capture.
      throw error;
    }
  }
  return { order, payment: await Payment.findById(payment._id), gateway, ...(createdInThisRequest ? { pickupCode } : {}), reused: !createdInThisRequest };
}

export async function markFoodPaymentCaptured(paymentId: string, gatewayPaymentId: string) {
  await inTransaction(async (session) => {
    const payment = await Payment.findById(paymentId).session(session);
    if (!payment) throw new HttpError(404, "Payment not found", "PAYMENT_NOT_FOUND");
    if (["CAPTURED", "REFUND_PENDING", "PARTIALLY_REFUNDED", "REFUNDED"].includes(payment.status)) {
      if (payment.gatewayPaymentId && payment.gatewayPaymentId !== gatewayPaymentId) throw new HttpError(409, "A different gateway payment is already linked to this record", "GATEWAY_PAYMENT_MISMATCH");
      return;
    }
    if (payment.ownerType === "RIDE") {
      // Acknowledge obsolete Ride gateway records without changing their state.
      // New Bike Ride payments are direct Cash/UPI and never enter this flow.
      return;
    }
    payment.status = "CAPTURED"; payment.gatewayPaymentId = gatewayPaymentId; payment.capturedAt = new Date(); await payment.save({ session });
    const order = await FoodOrder.findOne({ _id: payment.ownerId, paymentStatus: { $in: ["PENDING", "FAILED"] } }).session(session);
    if (order) {
      const wasAwaitingCheckout = order.orderStatus === "PAYMENT_PENDING";
      order.paymentStatus = "PAID";
      if (wasAwaitingCheckout) order.orderStatus = "PLACED";
      else if (["CANCELLED", "REJECTED", "FAILED"].includes(order.orderStatus)) {
        order.settlementResolutionStatus = "ON_HOLD";
        order.settlementResolutionNote = "Payment was captured after the order became terminal; manual resolution is required.";
      }
      await order.save({ session });
      if (wasAwaitingCheckout && order.cartId) {
        await ActiveFoodCart.updateOne({ customerId: order.customerId, cartId: order.cartId, checkoutOrderId: order._id, state: "CHECKOUT_PENDING" }, {
          $set: { cartId: crypto.randomUUID(), outletId: null, restaurantId: null, items: [], version: 0, state: "ACTIVE", checkoutOrderId: null, checkoutQuoteId: null, checkoutIdempotencyKey: null, legacyCartMigrationConsumedAt: new Date() },
        }, { session });
      }
      await recordRangeUnlockFeeCollection(order, payment, session);
      const reservation = await CouponReservation.findOne({ orderId: order._id, status: { $in: ["RESERVED", "RELEASED"] } }).session(session);
      if (reservation) {
        const wasReserved = reservation.status === "RESERVED";
        const consumed = await CouponReservation.updateOne({ _id: reservation._id, status: reservation.status }, { $set: { status: "CONSUMED", consumedAt: new Date() } }, { session });
        if (consumed.modifiedCount === 1) {
          // If a provider capture webhook races after a timeout/release decision,
          // honour the verified paid order: consume usage, reducing reservedCount
          // only when this reservation was still active.
          const quotaUpdate = wasReserved
            ? await Coupon.updateOne({ _id: reservation.couponId, reservedCount: { $gt: 0 } }, { $inc: { reservedCount: -1, usedCount: 1 } }, { session })
            : await Coupon.updateOne({ _id: reservation.couponId }, { $inc: { usedCount: 1 } }, { session });
          if (quotaUpdate.modifiedCount !== 1) throw new HttpError(409, "Coupon reservation accounting is inconsistent", "COUPON_RESERVATION_MISMATCH");
        }
      }
      if (wasAwaitingCheckout) {
        order.alertEventVersion = Math.max(1, Number(order.alertEventVersion ?? 0));
        await order.save({ session });
        await insertOrderAlertEvent(order, "NEW_ORDER", order.alertEventVersion, session);
      }
      if (Number(order.customerDeliveryChargePaise ?? 0) > 0) {
        await RestaurantLedgerEntry.create([{
          operationKey: `food-payment:${String(payment._id)}:delivery-charge-credit`, eventType: "CUSTOMER_DELIVERY_CHARGE_CREDIT",
          restaurantId: order.restaurantId, outletId: order.outletId, foodOrderId: order._id, paymentId: payment._id,
          amountPaise: order.customerDeliveryChargePaise, parcelFarePaise: order.parcelFarePaise,
          customerDeliveryChargePaise: order.customerDeliveryChargePaise, captainCollectionPaise: order.captainCollectionPaise,
          customerPaymentConfirmedAt: payment.capturedAt, merchantCreditStatus: "NOT_ROUTED",
        }], { session });
      }
    }
  });
}

export async function releaseCouponReservationForOrder(orderId: string, session?: any) {
  const reservation = await CouponReservation.findOneAndUpdate({ orderId, status: "RESERVED" }, { $set: { status: "RELEASED", releasedAt: new Date() } }, { new: true, session });
  if (!reservation) return false;
  const couponUpdate = await Coupon.updateOne({ _id: reservation.couponId, reservedCount: { $gt: 0 } }, { $inc: { reservedCount: -1 } }, { session });
  if (couponUpdate.modifiedCount !== 1) throw new HttpError(409, "Coupon reservation accounting is inconsistent", "COUPON_RESERVATION_MISMATCH");
  return true;
}

export async function markFoodPaymentFailed(paymentId: string, reason?: string) {
  await inTransaction(async session => {
    // A delayed failure event must never downgrade a payment already confirmed as captured.
    const existingPayment = await Payment.findById(paymentId).session(session);
    if (existingPayment?.ownerType === "RIDE") return;
    const payment = await Payment.findOneAndUpdate({ _id: paymentId, ownerType: "FOOD_ORDER", status: { $in: ["CREATED", "PENDING"] } }, { $set: { status: "FAILED", failureReason: String(reason ?? "Payment failed").slice(0, 250) } }, { new: true, session });
    if (payment?.ownerType === "FOOD_ORDER") {
      const order = await FoodOrder.findOne({ _id: payment.ownerId, paymentStatus: { $in: ["PENDING", "FAILED"] } }).session(session);
      if (order) {
        order.paymentStatus = "FAILED";
        if (order.orderStatus === "PAYMENT_PENDING") order.orderStatus = "FAILED";
        await order.save({ session });
        if (order.cartId) await ActiveFoodCart.updateOne({ customerId: order.customerId, cartId: order.cartId, checkoutOrderId: order._id, state: "CHECKOUT_PENDING" }, {
          $set: { state: "ACTIVE", checkoutOrderId: null, checkoutQuoteId: null, checkoutIdempotencyKey: null }, $inc: { version: 1 },
        }, { session });
        await releaseCouponReservationForOrder(String(order._id), session);
      }
    }
  });
}


/**
 * Recover the authenticated customer's existing unpaid checkout. This function
 * never creates a new FoodOrder: it reconciles or safely reuses the Payment and
 * stable Razorpay receipt for the already-persisted order.
 */
export async function recoverCustomerFoodCheckout(customerId: string, requestedOrderId?: string, requestedIdempotencyKey?: string) {
  const orderQuery: Record<string, any> = requestedOrderId
    ? { _id: requestedOrderId, customerId }
    : requestedIdempotencyKey
      ? { customerId, idempotencyKey: requestedIdempotencyKey }
      : { customerId, orderStatus: "PAYMENT_PENDING", paymentStatus: "PENDING" };
  const order = await FoodOrder.findOne(orderQuery).sort({ createdAt: -1 });
  if (!order) return { state: "NONE" as const };

  const payment = order.paymentId ? await Payment.findOne({ _id: order.paymentId, customerId, ownerType: "FOOD_ORDER", ownerId: order._id }) : null;
  if (!payment) throw new HttpError(409, "The pending checkout has no matching payment record. Contact support for reconciliation.", "CHECKOUT_PAYMENT_RECORD_MISSING");

  if (payment.status === "CAPTURED" || order.paymentStatus === "PAID") {
    return {
      state: "PAID" as const,
      order: { id: String(order._id), orderNumber: order.orderNumber, orderStatus: order.orderStatus, paymentStatus: order.paymentStatus, payablePaise: Number(order.payablePaise), createdAt: order.createdAt },
      payment: { id: String(payment._id), status: payment.status, amountPaise: Number(payment.amountPaise) },
    };
  }
  if (payment.status === "FAILED" || order.paymentStatus === "FAILED" || order.orderStatus === "FAILED") {
    return {
      state: "FAILED" as const,
      order: { id: String(order._id), orderNumber: order.orderNumber, orderStatus: order.orderStatus, paymentStatus: order.paymentStatus, payablePaise: Number(order.payablePaise), createdAt: order.createdAt },
      payment: { id: String(payment._id), status: payment.status, amountPaise: Number(payment.amountPaise) },
    };
  }
  if (["CANCELLED", "REJECTED"].includes(String(order.orderStatus))) {
    return {
      state: "CANCELLED" as const,
      order: { id: String(order._id), orderNumber: order.orderNumber, orderStatus: order.orderStatus, paymentStatus: order.paymentStatus, payablePaise: Number(order.payablePaise), createdAt: order.createdAt },
      payment: { id: String(payment._id), status: payment.status, amountPaise: Number(payment.amountPaise) },
    };
  }
  if (order.orderStatus !== "PAYMENT_PENDING" || !["CREATED", "PENDING"].includes(String(payment.status))) {
    return {
      state: "PAYMENT_UNKNOWN" as const,
      order: { id: String(order._id), orderNumber: order.orderNumber, orderStatus: order.orderStatus, paymentStatus: order.paymentStatus, payablePaise: Number(order.payablePaise), createdAt: order.createdAt },
      payment: { id: String(payment._id), status: payment.status, amountPaise: Number(payment.amountPaise) },
    };
  }

  let providerState: "CAPTURED" | "FAILED" | "PENDING" | "UNKNOWN" = "UNKNOWN";
  if (payment.gatewayOrderId || ["UNKNOWN", "CREATING"].includes(String(payment.gatewayOrderCreateState))) {
    const reconciled = await reconcilePendingGatewayPayment(String(payment._id));
    providerState = reconciled.state;
    if (reconciled.state === "CAPTURED") await markFoodPaymentCaptured(String(payment._id), reconciled.gatewayPaymentId);
    else if (reconciled.state === "FAILED") await markFoodPaymentFailed(String(payment._id), "Payment provider confirmed that the payment attempt failed or expired");
    else if (reconciled.state === "UNKNOWN") {
      // Unknown provider outcome is not proof that the old attempt is unpaid.
      // Do not reopen the gateway order or create another provider attempt until
      // the existing stable receipt/order has been reconciled.
      const [unknownOrder, unknownPayment] = await Promise.all([
        FoodOrder.findOne({ _id: order._id, customerId }),
        Payment.findById(payment._id),
      ]);
      if (!unknownOrder || !unknownPayment) throw new HttpError(404, "Checkout recovery record was not found", "CHECKOUT_NOT_FOUND");
      return {
        state: "PAYMENT_UNKNOWN" as const,
        order: { id: String(unknownOrder._id), orderNumber: unknownOrder.orderNumber, orderStatus: unknownOrder.orderStatus, paymentStatus: unknownOrder.paymentStatus, payablePaise: Number(unknownOrder.payablePaise), createdAt: unknownOrder.createdAt },
        payment: { id: String(unknownPayment._id), status: unknownPayment.status, amountPaise: Number(unknownPayment.amountPaise) },
        gateway: null,
        recoveryErrorCode: "PAYMENT_PROVIDER_RECONCILIATION_PENDING",
        providerState: "UNKNOWN" as const,
      };
    }
  }

  let latestOrder = await FoodOrder.findOne({ _id: order._id, customerId });
  let latestPayment = await Payment.findById(payment._id);
  if (!latestOrder || !latestPayment) throw new HttpError(404, "Checkout recovery record was not found", "CHECKOUT_NOT_FOUND");
  if (latestPayment.status === "CAPTURED" || latestOrder.paymentStatus === "PAID") {
    return {
      state: "PAID" as const,
      order: { id: String(latestOrder._id), orderNumber: latestOrder.orderNumber, orderStatus: latestOrder.orderStatus, paymentStatus: latestOrder.paymentStatus, payablePaise: Number(latestOrder.payablePaise), createdAt: latestOrder.createdAt },
      payment: { id: String(latestPayment._id), status: latestPayment.status, amountPaise: Number(latestPayment.amountPaise) },
    };
  }
  if (latestPayment.status === "FAILED" || latestOrder.paymentStatus === "FAILED" || latestOrder.orderStatus === "FAILED") {
    return {
      state: "FAILED" as const,
      order: { id: String(latestOrder._id), orderNumber: latestOrder.orderNumber, orderStatus: latestOrder.orderStatus, paymentStatus: latestOrder.paymentStatus, payablePaise: Number(latestOrder.payablePaise), createdAt: latestOrder.createdAt },
      payment: { id: String(latestPayment._id), status: latestPayment.status, amountPaise: Number(latestPayment.amountPaise) },
    };
  }

  let gateway: any = null;
  let recoveryErrorCode: string | null = null;
  try {
    gateway = await createGatewayOrder(String(latestPayment._id), Number(latestPayment.amountPaise), latestOrder.orderNumber, { orderId: String(latestOrder._id), orderNumber: latestOrder.orderNumber });
  } catch (error: any) {
    recoveryErrorCode = String(error?.code ?? error?.response?.data?.error?.code ?? "PAYMENT_PROVIDER_UNAVAILABLE");
  }
  latestOrder = await FoodOrder.findOne({ _id: order._id, customerId });
  latestPayment = await Payment.findById(payment._id);
  if (!latestOrder || !latestPayment) throw new HttpError(404, "Checkout recovery record was not found", "CHECKOUT_NOT_FOUND");
  if (latestPayment.status === "CAPTURED" || latestOrder.paymentStatus === "PAID") {
    return {
      state: "PAID" as const,
      order: { id: String(latestOrder._id), orderNumber: latestOrder.orderNumber, orderStatus: latestOrder.orderStatus, paymentStatus: latestOrder.paymentStatus, payablePaise: Number(latestOrder.payablePaise), createdAt: latestOrder.createdAt },
      payment: { id: String(latestPayment._id), status: latestPayment.status, amountPaise: Number(latestPayment.amountPaise) },
    };
  }
  return {
    state: gateway ? "PAYMENT_PENDING" as const : "PAYMENT_UNKNOWN" as const,
    order: { id: String(latestOrder._id), orderNumber: latestOrder.orderNumber, orderStatus: latestOrder.orderStatus, paymentStatus: latestOrder.paymentStatus, payablePaise: Number(latestOrder.payablePaise), createdAt: latestOrder.createdAt },
    payment: { id: String(latestPayment._id), status: latestPayment.status, amountPaise: Number(latestPayment.amountPaise), gatewayOrderId: latestPayment.gatewayOrderId ?? gateway?.gatewayOrderId ?? null },
    gateway: gateway ? { gatewayOrderId: gateway.gatewayOrderId, keyId: gateway.keyId, amountPaise: gateway.amountPaise, currency: gateway.currency } : null,
    recoveryErrorCode,
    providerState,
  };
}

export async function rotateFoodHandoverCode(orderId: string, customerId: string) {
  const current = await FoodOrder.findOne({ _id: orderId, customerId, paymentStatus: "PAID", orderStatus: "OUT_FOR_DELIVERY" });
  if (!current) throw new HttpError(409, "This order is not eligible for a delivery completion PIN", "HANDOVER_CODE_UNAVAILABLE");
  const delivery = await DeliveryJob.findOne({ foodOrderId: current._id, customerArrivalPinVerifiedAt: { $ne: null }, status: "OUT_FOR_DELIVERY" }).select("_id");
  if (!delivery) throw new HttpError(409, "Customer Arrival PIN must be verified before the delivery completion PIN is available", "CUSTOMER_ARRIVAL_NOT_VERIFIED");
  const now = new Date();
  if (current.pickupCodeRotatedAt && now.getTime() - current.pickupCodeRotatedAt.getTime() < 30_000) {
    throw new HttpError(429, "Please wait before requesting another handover code", "HANDOVER_CODE_COOLDOWN", { retryAfterSeconds: Math.ceil((30_000 - (now.getTime() - current.pickupCodeRotatedAt.getTime())) / 1000) });
  }
  const code = secureCode();
  const changed = await FoodOrder.findOneAndUpdate(
    { _id: current._id, customerId, paymentStatus: "PAID", orderStatus: "OUT_FOR_DELIVERY", pickupCodeVerifiedAt: null, pickupCodeRotatedAt: current.pickupCodeRotatedAt ?? null },
    { $set: { pickupCodeHash: hashOtp(customerId, "FOOD_PICKUP", code), pickupCodeEncrypted: encryptSensitive(code), pickupCodeAttempts: 0, pickupCodeVerifiedAt: null, pickupCodeRotatedAt: now } },
    { new: true },
  );
  if (!changed) throw new HttpError(409, "Order changed while refreshing the handover code", "HANDOVER_CODE_CONFLICT");
  return { pickupCode: code, refreshedAt: now.toISOString() };
}

export async function markFoodOrderReady(orderId: string, outletId: string, staffId: string) {
  return inTransaction(async (session) => {
    const order = await FoodOrder.findOne({ _id: orderId, outletId, paymentStatus: "PAID" }).session(session);
    if (!order) throw new HttpError(404, "Paid order not found for this outlet", "ORDER_NOT_FOUND");
    if (["DELIVERY_JOB_CREATED", "OUT_FOR_DELIVERY", "DELIVERED", "COMPLETED"].includes(order.orderStatus)) return order;
    if (order.orderStatus !== "READY") {
      if (!["ACCEPTED", "PREPARING"].includes(order.orderStatus)) throw new HttpError(409, "Order cannot be marked ready from its current state", "INVALID_ORDER_TRANSITION");
      const now = new Date();
      order.orderStatus = "READY";
      order.readyAt = now;
      order.dispatchAt = new Date(now.getTime() + 30_000);
      order.readyBy = staffId as any;
      await order.save({ session });
    }
    const readyAt = order.readyAt ?? new Date();
    await DurableJob.updateOne(
      { key: `food-delivery:${String(order._id)}` },
      { $setOnInsert: { type: "CREATE_FOOD_DELIVERY", key: `food-delivery:${String(order._id)}`, payload: { orderId: String(order._id) }, dueAt: new Date(readyAt.getTime() + 30_000), status: "PENDING" } },
      { upsert: true, session },
    );
    return order;
  });
}

export async function transitionFoodOrder(orderId: string, allowed: string[], next: string, update: Record<string, unknown> = {}) {
  const order = await FoodOrder.findOneAndUpdate({ _id: orderId, orderStatus: { $in: allowed }, paymentStatus: "PAID" }, { $set: { orderStatus: next, ...update } }, { new: true });
  if (!order) throw new HttpError(409, "Order status changed or the requested transition is not allowed", "INVALID_ORDER_TRANSITION");
  return order;
}


/**
 * Durable coupon reservation recovery. A reservation is released only after a
 * terminal provider outcome or an order that never reached the gateway. Unknown
 * provider outcomes stay reserved and are retried; timeout is not proof of failure.
 */
export async function reconcileCouponReservation(orderId: string): Promise<"DONE" | "DEFER"> {
  const reservation = await CouponReservation.findOne({ orderId, status: "RESERVED" });
  if (!reservation) return "DONE";
  const order = await FoodOrder.findById(orderId).select("orderStatus paymentStatus");
  const payment = await Payment.findById(reservation.paymentId);
  if (!order || !payment) return "DEFER";
  if (payment.status === "CAPTURED") return "DONE";
  if (mayReleaseCouponReservation({
    orderStatus: order.orderStatus,
    paymentStatus: payment.status,
    gatewayOrderState: String(payment.gatewayOrderCreateState ?? "IDLE"),
    hasGatewayOrder: Boolean(payment.gatewayOrderId),
    hasQrCode: Boolean(payment.qrCodeId),
  })) {
    await releaseCouponReservationForOrder(orderId);
    return "DONE";
  }
  const { reconcilePendingGatewayPayment } = await import("./razorpay.service.js");
  const provider = await reconcilePendingGatewayPayment(String(payment._id));
  if (provider.state === "CAPTURED") {
    await markFoodPaymentCaptured(String(payment._id), provider.gatewayPaymentId);
    return "DONE";
  }
  if (provider.state === "FAILED") {
    await markFoodPaymentFailed(String(payment._id), "Razorpay confirmed that the payment resource is closed or failed");
    return "DONE";
  }
  if (mayExpireUnpaidCouponReservation({ orderStatus: order.orderStatus, paymentStatus: payment.status, providerState: provider.state, expiresAt: reservation.expiresAt })) {
    // Expire the local checkout only after a successful provider reconciliation
    // proves that no payment has been captured. Unknown/provider-outage results
    // remain reserved. A later capture is still accepted as a terminal manual hold.
    await inTransaction(async session => {
      const currentPayment = await Payment.findOne({ _id: payment._id, status: { $in: ["CREATED", "PENDING"] } }).session(session);
      const currentOrder = await FoodOrder.findOne({ _id: orderId, paymentStatus: { $in: ["PENDING", "FAILED"] }, orderStatus: { $in: ["PAYMENT_PENDING", "CANCELLED", "REJECTED", "FAILED"] } }).session(session);
      if (!currentPayment || !currentOrder) return;
      if (currentOrder.orderStatus === "PAYMENT_PENDING") {
        currentOrder.orderStatus = "FAILED";
        await currentOrder.save({ session });
      }
      await releaseCouponReservationForOrder(orderId, session);
    });
    return "DONE";
  }
  return "DEFER";
}
