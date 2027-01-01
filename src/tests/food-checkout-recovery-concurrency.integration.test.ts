import test from "node:test";
import assert from "node:assert/strict";
import crypto from "node:crypto";
import mongoose from "mongoose";
import axios from "axios";
import {
  ActiveFoodCart,
  CheckoutQuote,
  Customer,
  CustomerAddress,
  DurableJob,
  FoodCartMutation,
  FoodOrder,
  MenuCategory,
  MenuItem,
  OrderAlertOutbox,
  Payment,
  PricingConfiguration,
  Restaurant,
  RestaurantOutlet,
} from "../models/index.js";
import { env } from "../config/env.js";
import { replaceActiveFoodCart, buildFoodPricingFingerprint } from "../services/cart.service.js";
import { quoteFoodOrder, createFoodOrder, markFoodPaymentCaptured, markFoodPaymentFailed, recoverCustomerFoodCheckout } from "../services/foodOrder.service.js";

const mongoUri = process.env.BYLOOP_MONGODB_TEST_URI;
const mongoDbName = process.env.BYLOOP_MONGODB_TEST_DB;
let phoneCounter = 0;
const uniquePhone = () => `998${String(++phoneCounter).padStart(7, "0")}`;

const testModels = [
  Customer, Restaurant, RestaurantOutlet, MenuCategory, MenuItem, CustomerAddress,
  PricingConfiguration, ActiveFoodCart, FoodCartMutation, CheckoutQuote,
  FoodOrder, Payment, OrderAlertOutbox, DurableJob,
];

async function createCustomer(label: string) {
  return Customer.create({ phone: uniquePhone(), name: `Checkout Integration ${label}`, active: true });
}

async function createOutlet(label: string, restaurant?: any) {
  const owner = restaurant ?? await Restaurant.create({ name: `Checkout Integration Restaurant ${label}`, cuisine: "Test", active: true });
  const suffix = `${Date.now()}-${phoneCounter}-${crypto.randomBytes(3).toString("hex")}`;
  const outlet = await RestaurantOutlet.create({
    restaurantId: owner._id,
    name: `Integration Outlet ${label}`,
    code: `FOOD-IT-${suffix}`,
    address: `1 Integration Test Road, ${label}`,
    location: { type: "Point", coordinates: [72.5, 23.0] },
    latitude: 23.0,
    longitude: 72.5,
    active: true,
    deliveryEnabled: true,
    acceptingOrders: true,
    maxDeliveryRadiusKm: 7,
  });
  const category = await MenuCategory.create({ outletId: outlet._id, name: `Category ${label}`, active: true });
  const menuItem = await MenuItem.create({
    restaurantId: owner._id, outletId: outlet._id, categoryId: category._id,
    name: `Test item ${label}`, description: "Integration fixture", pricePaise: 5000,
    available: true, veg: true, options: [],
  });
  return { restaurant: owner, outlet, category, menuItem };
}

async function seedCheckout(customer: any, destination: any) {
  const address = await CustomerAddress.create({
    customerId: customer._id,
    label: "Test",
    addressLine: "1 Integration Test Road",
    contactName: "Test Customer",
    contactPhone: customer.phone,
    location: { type: "Point", coordinates: [destination.outlet.longitude, destination.outlet.latitude] },
    latitude: destination.outlet.latitude,
    longitude: destination.outlet.longitude,
    isDefault: true,
  });
  const cartId = crypto.randomUUID();
  const itemLines = [{ menuItemId: String(destination.menuItem._id), quantity: 1, instructions: "", options: [] as string[] }];
  await ActiveFoodCart.create({
    customerId: customer._id, cartId, restaurantId: destination.restaurant._id,
    outletId: destination.outlet._id,
    items: itemLines.map((line) => ({ ...line, menuItemId: destination.menuItem._id })),
    version: 0, state: "ACTIVE",
  });
  const quote = await quoteFoodOrder({
    customerId: String(customer._id), outletId: String(destination.outlet._id),
    addressId: String(address._id), items: itemLines, couponCode: "",
  });
  const quoteId = crypto.randomUUID();
  const pricingFingerprint = buildFoodPricingFingerprint(quote, {
    cartId, version: 0, outletId: String(destination.outlet._id),
    addressId: String(address._id), couponCode: "",
  });
  await CheckoutQuote.create({
    quoteId, customerId: customer._id, cartId, cartVersion: 0,
    outletId: destination.outlet._id, addressId: address._id,
    couponCode: "", pricingFingerprint, breakdown: {},
    expiresAt: new Date(Date.now() + 5 * 60_000), consumedAt: null,
  });
  return {
    customerId: String(customer._id), cartId, cartVersion: 0,
    quoteId, addressId: String(address._id), couponCode: "",
    idempotencyKey: `food-it-${crypto.randomUUID()}`,
    paymentMethod: "RAZORPAY",
  };
}

async function seedPendingPayment(customer: any, destination: any, suffix: string, status: "CREATED" | "PENDING" = "CREATED", gatewayOrderId: string | null = null, gatewayOrderCreateState: "IDLE" | "CREATED" | "UNKNOWN" = "IDLE") {
  const cartId = crypto.randomUUID();
  const order = await FoodOrder.create({
    orderNumber: `BL-IT-${suffix}-${crypto.randomBytes(3).toString("hex")}`,
    customerId: customer._id,
    cartId,
    cartVersion: 4,
    checkoutQuoteId: `quote-${suffix}`,
    checkoutAddressId: new mongoose.Types.ObjectId(),
    restaurantId: destination.restaurant._id,
    outletId: destination.outlet._id,
    outletSnapshot: { restaurantName: destination.restaurant.name, outletName: destination.outlet.name, address: destination.outlet.address, latitude: destination.outlet.latitude, longitude: destination.outlet.longitude },
    customerAddressSnapshot: { label: "Test", addressLine: "1 Integration Test Road", latitude: destination.outlet.latitude, longitude: destination.outlet.longitude },
    items: [{ menuItemId: destination.menuItem._id, name: destination.menuItem.name, quantity: 1, unitPricePaise: 5000, totalPricePaise: 5000, instructions: "", options: [] }],
    subtotalPaise: 5000,
    discountPaise: 0,
    customerDeliveryChargePaise: 0,
    payablePaise: 5000,
    parcelFarePaise: 0,
    captainCollectionPaise: 0,
    parcelDistanceKm: 0,
    orderStatus: "PAYMENT_PENDING",
    paymentStatus: "PENDING",
    paymentMethod: "RAZORPAY",
    pickupCodeHash: "integration-test-hash",
    idempotencyKey: `food-it-payment-${suffix}`,
  });
  const payment = await Payment.create({
    ownerType: "FOOD_ORDER", ownerId: order._id, customerId: customer._id,
    amountPaise: 5000, status, provider: "RAZORPAY",
    gatewayOrderId,
    gatewayOrderReceipt: gatewayOrderId ? `BLPAY-${new mongoose.Types.ObjectId()}` : null,
    gatewayOrderCreateState,
    idempotencyKey: `FOOD:${order.idempotencyKey}`,
  });
  order.paymentId = payment._id;
  await order.save();
  const cart = await ActiveFoodCart.create({
    customerId: customer._id, cartId, restaurantId: destination.restaurant._id,
    outletId: destination.outlet._id,
    items: [{ menuItemId: destination.menuItem._id, quantity: 1, instructions: "", options: [] }],
    version: 4, state: "CHECKOUT_PENDING", checkoutOrderId: order._id,
    checkoutQuoteId: order.checkoutQuoteId, checkoutIdempotencyKey: order.idempotencyKey,
  });
  return { order, payment, cart };
}

const originalAxiosGet = axios.get;
const originalAxiosPost = axios.post;
const originalRazorpayKeyId = env.razorpayKeyId;
const originalRazorpayKeySecret = env.razorpayKeySecret;
function installFakeRazorpay() {
  env.razorpayKeyId = "rzp_test_integration_key";
  env.razorpayKeySecret = "integration-only-secret";
  axios.post = (async (_url: string, body: any) => ({
    data: { id: `order_${body.receipt}`, receipt: body.receipt, amount: body.amount, currency: "INR" },
  })) as typeof axios.post;
}
function restoreAxios() {
  axios.get = originalAxiosGet;
  axios.post = originalAxiosPost;
  env.razorpayKeyId = originalRazorpayKeyId;
  env.razorpayKeySecret = originalRazorpayKeySecret;
}

const singleWinner = async (settled: PromiseSettledResult<unknown>[]) => {
  assert.equal(settled.filter((item) => item.status === "fulfilled").length, 1, "one optimistic cart mutation must commit");
  const loser = settled.find((item) => item.status === "rejected") as PromiseRejectedResult | undefined;
  assert.ok(loser, "the stale concurrent cart mutation must be rejected");
  assert.equal((loser.reason as any)?.code, "CART_VERSION_CONFLICT");
};

test("Food cart and checkout recovery concurrency on a transaction-enabled MongoDB replica set", {
  skip: !mongoUri || !mongoDbName
    ? "Set BYLOOP_MONGODB_TEST_URI and BYLOOP_MONGODB_TEST_DB to run food checkout concurrency integration tests"
    : false,
  timeout: 180_000,
}, async (t) => {
  assert.match(String(mongoDbName), /test/i, "BYLOOP_MONGODB_TEST_DB must name a test database");
  await mongoose.connect(String(mongoUri), { dbName: String(mongoDbName), serverSelectionTimeoutMS: 10_000 });
  try {
    const hello: any = await mongoose.connection.db!.admin().command({ hello: 1 });
    if (!hello.setName && hello.msg !== "isdbgrid") {
      t.skip("A MongoDB replica set or mongos is required; standalone MongoDB cannot verify transaction semantics");
      return;
    }

    await mongoose.connection.db!.dropDatabase();
    for (const model of testModels) await model.init();
    await PricingConfiguration.create({
      key: "FOOD-CHECKOUT-INTEGRATION", version: 1, active: true,
      effectiveFrom: new Date(Date.now() - 60_000), effectiveTo: null,
      maxDeliveryRadiusKm: 7,
      parcelFareSlabs: [{ minKm: 0, maxKm: 7, amountPaise: 1000 }],
      customerDeliveryDistanceSlabs: [{ minKm: 0, maxKm: 7, amountPaise: 0 }],
      customerDeliveryCartValueSlabs: [{ minCartPaise: 0, maxCartPaise: null, amountPaise: 0 }],
      customerDeliveryCombineMode: "MAX",
    });
    const outletA = await createOutlet("A");
    const outletB = await createOutlet("B");
    const outletC = await createOutlet("C");
    installFakeRazorpay();

    await t.test("simultaneous Restaurant A and Restaurant B additions cannot mix or overwrite the winning cart", async () => {
      const customer = await createCustomer("different restaurants");
      const cart = await ActiveFoodCart.create({ customerId: customer._id, cartId: crypto.randomUUID(), items: [], version: 0, state: "ACTIVE" });
      const results = await Promise.allSettled([
        replaceActiveFoodCart({ customerId: String(customer._id), outletId: String(outletA.outlet._id), items: [{ menuItemId: String(outletA.menuItem._id), quantity: 1 }], expectedCartId: cart.cartId, expectedVersion: 0, idempotencyKey: `cart-it-a-${crypto.randomUUID()}`, replaceDifferentOutlet: true }),
        replaceActiveFoodCart({ customerId: String(customer._id), outletId: String(outletB.outlet._id), items: [{ menuItemId: String(outletB.menuItem._id), quantity: 1 }], expectedCartId: cart.cartId, expectedVersion: 0, idempotencyKey: `cart-it-b-${crypto.randomUUID()}`, replaceDifferentOutlet: true }),
      ]);
      await singleWinner(results);
      const final = await ActiveFoodCart.findOne({ customerId: customer._id });
      assert.ok([String(outletA.outlet._id), String(outletB.outlet._id)].includes(String(final?.outletId)));
      assert.equal(final?.items.length, 1);
      assert.equal(String(final?.items[0]?.menuItemId), String(String(final?.outletId) === String(outletA.outlet._id) ? outletA.menuItem._id : outletB.menuItem._id));
    });

    await t.test("same-restaurant simultaneous additions from stale devices commit one full snapshot", async () => {
      const customer = await createCustomer("same restaurant adds");
      const secondCategory = await MenuCategory.create({ outletId: outletA.outlet._id, name: `Second Category ${crypto.randomUUID()}`, active: true });
      const secondItem = await MenuItem.create({ restaurantId: outletA.restaurant._id, outletId: outletA.outlet._id, categoryId: secondCategory._id, name: "Second Test Item", pricePaise: 2500, available: true });
      const cart = await ActiveFoodCart.create({ customerId: customer._id, cartId: crypto.randomUUID(), items: [], version: 0, state: "ACTIVE" });
      const results = await Promise.allSettled([
        replaceActiveFoodCart({ customerId: String(customer._id), outletId: String(outletA.outlet._id), items: [{ menuItemId: String(outletA.menuItem._id), quantity: 1 }], expectedCartId: cart.cartId, expectedVersion: 0, idempotencyKey: `cart-it-same-a-${crypto.randomUUID()}` }),
        replaceActiveFoodCart({ customerId: String(customer._id), outletId: String(outletA.outlet._id), items: [{ menuItemId: String(secondItem._id), quantity: 1 }], expectedCartId: cart.cartId, expectedVersion: 0, idempotencyKey: `cart-it-same-b-${crypto.randomUUID()}` }),
      ]);
      await singleWinner(results);
      const final = await ActiveFoodCart.findOne({ customerId: customer._id });
      assert.equal(final?.items.length, 1);
      assert.ok([String(outletA.menuItem._id), String(secondItem._id)].includes(String(final?.items[0]?.menuItemId)));
    });

    await t.test("concurrent quantity updates and multiple-device edits reject stale cart versions", async () => {
      const customer = await createCustomer("quantity edits");
      const cart = await ActiveFoodCart.create({ customerId: customer._id, cartId: crypto.randomUUID(), restaurantId: outletA.restaurant._id, outletId: outletA.outlet._id, items: [{ menuItemId: outletA.menuItem._id, quantity: 1, instructions: "", options: [] }], version: 7, state: "ACTIVE" });
      const results = await Promise.allSettled([
        replaceActiveFoodCart({ customerId: String(customer._id), outletId: String(outletA.outlet._id), items: [{ menuItemId: String(outletA.menuItem._id), quantity: 2 }], expectedCartId: cart.cartId, expectedVersion: 7, idempotencyKey: `cart-it-qty-a-${crypto.randomUUID()}` }),
        replaceActiveFoodCart({ customerId: String(customer._id), outletId: String(outletA.outlet._id), items: [{ menuItemId: String(outletA.menuItem._id), quantity: 3 }], expectedCartId: cart.cartId, expectedVersion: 7, idempotencyKey: `cart-it-qty-b-${crypto.randomUUID()}` }),
      ]);
      await singleWinner(results);
      const final = await ActiveFoodCart.findOne({ customerId: customer._id });
      assert.ok([2, 3].includes(Number(final?.items[0]?.quantity)));
      assert.equal(Number(final?.version), 8);
    });

    await t.test("concurrent cart replacements from one revision have a single winner", async () => {
      const customer = await createCustomer("cart replacement");
      const cart = await ActiveFoodCart.create({ customerId: customer._id, cartId: crypto.randomUUID(), restaurantId: outletA.restaurant._id, outletId: outletA.outlet._id, items: [{ menuItemId: outletA.menuItem._id, quantity: 1, instructions: "", options: [] }], version: 2, state: "ACTIVE" });
      const results = await Promise.allSettled([
        replaceActiveFoodCart({ customerId: String(customer._id), outletId: String(outletB.outlet._id), items: [{ menuItemId: String(outletB.menuItem._id), quantity: 1 }], expectedCartId: cart.cartId, expectedVersion: 2, idempotencyKey: `cart-it-replace-b-${crypto.randomUUID()}`, replaceDifferentOutlet: true }),
        replaceActiveFoodCart({ customerId: String(customer._id), outletId: String(outletC.outlet._id), items: [{ menuItemId: String(outletC.menuItem._id), quantity: 1 }], expectedCartId: cart.cartId, expectedVersion: 2, idempotencyKey: `cart-it-replace-c-${crypto.randomUUID()}`, replaceDifferentOutlet: true }),
      ]);
      await singleWinner(results);
      const final = await ActiveFoodCart.findOne({ customerId: customer._id });
      assert.ok([String(outletB.outlet._id), String(outletC.outlet._id)].includes(String(final?.outletId)));
      assert.equal(final?.items.length, 1);
    });

    await t.test("identical checkout retries reuse one immutable order/payment; changed request fields conflict", async () => {
      const customer = await createCustomer("idempotent checkout");
      const request = await seedCheckout(customer, outletA);
      const first = await createFoodOrder(request);
      assert.equal(first.reused, false);
      const retry = await createFoodOrder(request);
      assert.equal(retry.reused, true);
      assert.equal(String(retry.order._id), String(first.order._id));
      assert.equal(String(retry.payment?._id), String(first.payment?._id));
      assert.equal(Object.prototype.hasOwnProperty.call(retry.order.toObject(), "requestFingerprint"), false, "internal request fingerprint must not be exposed in the order response");
      assert.equal(await FoodOrder.countDocuments({ customerId: customer._id, idempotencyKey: request.idempotencyKey }), 1);
      assert.equal(await Payment.countDocuments({ ownerId: first.order._id, ownerType: "FOOD_ORDER" }), 1);

      for (const changed of [
        { cartId: crypto.randomUUID() }, { cartVersion: request.cartVersion + 1 },
        { quoteId: crypto.randomUUID() }, { addressId: String(new mongoose.Types.ObjectId()) },
        { couponCode: "DIFFERENT" }, { paymentMethod: "COD" },
        { specialInstructions: "Leave at the gate" },
      ]) {
        await assert.rejects(
          () => createFoodOrder({ ...request, ...changed }),
          (error: any) => error?.code === "IDEMPOTENCY_KEY_REUSED",
        );
      }
      await assert.rejects(
        () => createFoodOrder({ ...request, idempotencyKey: `new-method-${crypto.randomUUID()}`, paymentMethod: "COD" }),
        (error: any) => error?.code === "PAYMENT_METHOD_NOT_SUPPORTED",
      );
    });

    await t.test("simultaneous identical checkout submissions create only one order and one payment", async () => {
      const customer = await createCustomer("concurrent checkout");
      const request = await seedCheckout(customer, outletA);
      const results = await Promise.allSettled([createFoodOrder(request), createFoodOrder(request)]);
      const orders = await FoodOrder.find({ customerId: customer._id, idempotencyKey: request.idempotencyKey });
      assert.equal(orders.length, 1);
      assert.equal(await Payment.countDocuments({ ownerType: "FOOD_ORDER", ownerId: orders[0]!._id }), 1);
      const successes = results.filter((result) => result.status === "fulfilled") as PromiseFulfilledResult<any>[];
      assert.ok(successes.length >= 1);
      if (successes.length === 2) {
        assert.equal(String(successes[0]!.value.order._id), String(successes[1]!.value.order._id));
        assert.deepEqual(successes.map((result) => result.value.reused).sort(), [false, true]);
      }
      const errors = results.filter((result) => result.status === "rejected") as PromiseRejectedResult[];
      for (const failure of errors) assert.equal((failure.reason as any)?.code, "GATEWAY_ORDER_CREATION_IN_PROGRESS");
    });

    await t.test("second-device recovery resumes the same pending provider order and leaves unknown outcomes locked", async () => {
      const customer = await createCustomer("restart pending");
      const pending = await seedPendingPayment(customer, outletA, "restart", "PENDING", "rzp-existing-order", "CREATED");
      axios.get = (async (url: string) => {
        if (url.endsWith("/orders/rzp-existing-order/payments")) return { data: { items: [] } } as any;
        if (url.endsWith("/orders/rzp-existing-order")) return { data: { status: "created" } } as any;
        throw new Error(`Unexpected provider GET ${url}`);
      }) as typeof axios.get;
      const recovered = await recoverCustomerFoodCheckout(String(customer._id));
      assert.equal(recovered.state, "PAYMENT_PENDING");
      assert.equal((recovered as any).payment.gatewayOrderId, "rzp-existing-order");
      assert.equal(await FoodOrder.countDocuments({ customerId: customer._id }), 1);
      const lockedCart = await ActiveFoodCart.findById(pending.cart._id);
      assert.equal(lockedCart?.state, "CHECKOUT_PENDING");

      const unknownCustomer = await createCustomer("restart unknown provider");
      const unknown = await seedPendingPayment(unknownCustomer, outletA, "unknown", "PENDING", null, "UNKNOWN");
      axios.get = (async (url: string) => {
        if (url === "/orders") return { data: { items: [] } } as any;
        throw new Error(`Provider temporarily unavailable: ${url}`);
      }) as typeof axios.get;
      const unresolved = await recoverCustomerFoodCheckout(String(unknownCustomer._id));
      assert.equal(unresolved.state, "PAYMENT_UNKNOWN");
      const stillLocked = await ActiveFoodCart.findById(unknown.cart._id);
      assert.equal(stillLocked?.state, "CHECKOUT_PENDING", "unknown payment state must never unlock checkout");
      assert.equal(await FoodOrder.countDocuments({ customerId: unknownCustomer._id }), 1);
      const crossAccount = await recoverCustomerFoodCheckout(String(customer._id), String(unknown.order._id));
      assert.equal(crossAccount.state, "NONE", "recovery must be scoped to the authenticated customer");
    });

    await t.test("duplicate capture callbacks rotate to a fresh independent cart exactly once", async () => {
      const customer = await createCustomer("duplicate capture");
      const pending = await seedPendingPayment(customer, outletA, "capture", "PENDING");
      await Promise.all([
        markFoodPaymentCaptured(String(pending.payment._id), "rzp-captured-duplicate"),
        markFoodPaymentCaptured(String(pending.payment._id), "rzp-captured-duplicate"),
      ]);
      const [payment, order, freshCart] = await Promise.all([
        Payment.findById(pending.payment._id), FoodOrder.findById(pending.order._id), ActiveFoodCart.findById(pending.cart._id),
      ]);
      assert.equal(payment?.status, "CAPTURED");
      assert.equal(order?.paymentStatus, "PAID");
      assert.equal(order?.orderStatus, "PLACED");
      assert.equal(freshCart?.state, "ACTIVE");
      assert.equal(freshCart?.items.length, 0);
      assert.notEqual(freshCart?.cartId, pending.order.cartId);
      assert.ok(freshCart?.legacyCartMigrationConsumedAt instanceof Date);
      assert.equal(await OrderAlertOutbox.countDocuments({ orderId: pending.order._id }), 1);

      const newCartId = String(freshCart!.cartId);
      await replaceActiveFoodCart({
        customerId: String(customer._id), outletId: String(outletB.outlet._id),
        items: [{ menuItemId: String(outletB.menuItem._id), quantity: 1 }],
        expectedCartId: newCartId, expectedVersion: Number(freshCart!.version),
        idempotencyKey: `new-cart-after-payment-${crypto.randomUUID()}`, replaceDifferentOutlet: true,
      });
      const updatedCart = await ActiveFoodCart.findById(pending.cart._id);
      const unchangedOrder = await FoodOrder.findById(pending.order._id);
      assert.equal(String(updatedCart?.cartId), newCartId);
      assert.equal(String(updatedCart?.outletId), String(outletB.outlet._id));
      assert.ok(updatedCart?.legacyCartMigrationConsumedAt instanceof Date);
      assert.equal(String(unchangedOrder?._id), String(pending.order._id));
      assert.equal(unchangedOrder?.items[0]?.quantity, 1, "new cart edits must not mutate the immutable order snapshot");
      const recoveredPaid = await recoverCustomerFoodCheckout(String(customer._id), String(pending.order._id));
      assert.equal(recoveredPaid.state, "PAID");
      // Simulate POST /orders/customer committing successfully while its HTTP
      // response is lost and the app restarts with only the stored idempotency key.
      const recoveredFromLostResponse = await recoverCustomerFoodCheckout(
        String(customer._id), undefined, String(pending.order.idempotencyKey),
      );
      assert.equal(recoveredFromLostResponse.state, "PAID");
      assert.equal(String((recoveredFromLostResponse as any).order.id), String(pending.order._id));
      const unrelatedCustomer = await createCustomer("lost response cross-account");
      const otherCustomerCannotRecover = await recoverCustomerFoodCheckout(
        String(unrelatedCustomer._id),
        undefined,
        String(pending.order.idempotencyKey),
      );
      assert.equal(otherCustomerCannotRecover.state, "NONE", "an idempotency key cannot recover another customer's order");
    });

    await t.test("definitive failure restores the same cart; failure callback duplication is harmless", async () => {
      const customer = await createCustomer("definitive failure");
      const pending = await seedPendingPayment(customer, outletA, "failure", "PENDING");
      await Promise.all([
        markFoodPaymentFailed(String(pending.payment._id), "provider definitive failure"),
        markFoodPaymentFailed(String(pending.payment._id), "provider duplicate failure"),
      ]);
      const [payment, order, restoredCart] = await Promise.all([
        Payment.findById(pending.payment._id), FoodOrder.findById(pending.order._id), ActiveFoodCart.findById(pending.cart._id),
      ]);
      assert.equal(payment?.status, "FAILED");
      assert.equal(order?.paymentStatus, "FAILED");
      assert.equal(order?.orderStatus, "FAILED");
      assert.equal(restoredCart?.state, "ACTIVE");
      assert.equal(restoredCart?.cartId, pending.order.cartId);
      assert.equal(restoredCart?.items.length, 1);
      assert.equal(restoredCart?.items[0]?.quantity, 1);
      const recovery = await recoverCustomerFoodCheckout(String(customer._id), String(pending.order._id));
      assert.equal(recovery.state, "FAILED");
    });

    await t.test("payment capture racing with definitive failure never downgrades a capture or strands the cart", async () => {
      const customer = await createCustomer("capture failure race");
      const pending = await seedPendingPayment(customer, outletA, "capture-fail-race", "PENDING");
      const race = await Promise.allSettled([
        markFoodPaymentCaptured(String(pending.payment._id), "rzp-race-captured"),
        markFoodPaymentFailed(String(pending.payment._id), "racing failure callback"),
      ]);
      for (const result of race) {
        if (result.status === "rejected") {
          assert.ok([112, 251, "TransientTransactionError"].includes((result.reason as any)?.code)
            || String((result.reason as any)?.message ?? "").includes("WriteConflict"));
        }
      }
      const [payment, order, cart] = await Promise.all([
        Payment.findById(pending.payment._id), FoodOrder.findById(pending.order._id), ActiveFoodCart.findById(pending.cart._id),
      ]);
      assert.ok(["CAPTURED", "FAILED"].includes(String(payment?.status)));
      assert.ok(["PAID", "FAILED"].includes(String(order?.paymentStatus)));
      assert.notEqual(cart?.state, "CHECKOUT_PENDING", "terminal provider resolution must not strand the active cart");
      if (payment?.status === "CAPTURED") {
        assert.equal(order?.paymentStatus, "PAID");
        assert.equal(payment.gatewayPaymentId, "rzp-race-captured");
      } else {
        assert.equal(order?.paymentStatus, "FAILED");
      }
    });

    assert.ok(await FoodCartMutation.countDocuments() > 0, "cart mutation tests must persist idempotency records");
  } finally {
    restoreAxios();
    await mongoose.disconnect();
  }
});
