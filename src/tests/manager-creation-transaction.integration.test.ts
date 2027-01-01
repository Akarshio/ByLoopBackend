import test from "node:test";
import assert from "node:assert/strict";
import mongoose from "mongoose";
import {
  Customer,
  Restaurant,
  RestaurantOutlet,
  RestaurantStaff,
  RestaurantManagerAudit,
} from "../models/index.js";
import { createRestaurantManager } from "../services/managerManagement.service.js";

const mongoUri = process.env.BYLOOP_MONGODB_TEST_URI;
const mongoDbName = process.env.BYLOOP_MONGODB_TEST_DB;

test("Manager creation is atomic on a transaction-enabled MongoDB replica set", {
  skip: !mongoUri || !mongoDbName
    ? "Set BYLOOP_MONGODB_TEST_URI and BYLOOP_MONGODB_TEST_DB to run Manager transaction integration tests"
    : false,
  timeout: 120_000,
}, async t => {
  assert.match(String(mongoDbName), /test/i, "BYLOOP_MONGODB_TEST_DB must name a test database");
  await mongoose.connect(String(mongoUri), { dbName: String(mongoDbName), serverSelectionTimeoutMS: 10_000 });
  try {
    const hello: any = await mongoose.connection.db!.admin().command({ hello: 1 });
    if (!hello.setName && hello.msg !== "isdbgrid") {
      t.skip("A MongoDB replica set or mongos is required; standalone MongoDB cannot verify transaction semantics");
      return;
    }

    await mongoose.connection.db!.dropDatabase();
    for (const model of [Customer, Restaurant, RestaurantOutlet, RestaurantStaff, RestaurantManagerAudit]) {
      await model.init();
    }

    const restaurant = await Restaurant.create({ name: "Manager Transaction Test Restaurant", cuisine: "Test" });
    const owner = await RestaurantStaff.create({
      phone: "9876500001", name: "Test Owner", role: "RESTAURANT_OWNER", restaurantId: restaurant._id, active: true,
    });
    const outlet = await RestaurantOutlet.create({
      restaurantId: restaurant._id,
      name: "Transaction Test Outlet",
      code: "MGR-TXN-OUTLET",
      address: "10 Test Street, Test City",
      location: { type: "Point", coordinates: [72.5, 23.0] },
      latitude: 23.0,
      longitude: 72.5,
      active: true,
    });

    const customer = await Customer.create({ phone: "9876500002", name: "Test Customer", active: true });
    const actor = { _id: owner._id, restaurantId: restaurant._id, role: "RESTAURANT_OWNER" };
    const created = await createRestaurantManager(actor, {
      phone: customer.phone,
      outletIds: [String(outlet._id)],
      permissions: { viewOrders: true },
    });
    assert.equal(created.userId, String(customer._id));
    assert.equal(await RestaurantStaff.countDocuments({
      restaurantId: restaurant._id, userId: customer._id, role: "RESTAURANT_MANAGER", active: true,
    }), 1);
    assert.equal(await RestaurantManagerAudit.countDocuments({
      restaurantId: restaurant._id, managerUserId: customer._id, action: "MANAGER_CREATED",
    }), 1);

    await t.test("duplicate creation requests do not create a second active membership", async () => {
      await assert.rejects(
        () => createRestaurantManager(actor, { phone: customer.phone, outletIds: [String(outlet._id)] }),
        (error: any) => error.code === "MANAGER_ALREADY_EXISTS",
      );
      assert.equal(await RestaurantStaff.countDocuments({
        restaurantId: restaurant._id, userId: customer._id, role: "RESTAURANT_MANAGER", active: true,
      }), 1);
    });

    await t.test("audit insertion failure rolls back the newly created membership", async () => {
      const secondCustomer = await Customer.create({ phone: "9876500003", name: "Rollback Customer", active: true });
      const originalCreate = (RestaurantManagerAudit as any).create;
      (RestaurantManagerAudit as any).create = async () => { throw new Error("Forced audit insertion failure"); };
      try {
        await assert.rejects(
          () => createRestaurantManager(actor, { phone: secondCustomer.phone, outletIds: [String(outlet._id)] }),
          /Forced audit insertion failure/,
        );
      } finally {
        (RestaurantManagerAudit as any).create = originalCreate;
      }
      assert.equal(await RestaurantStaff.countDocuments({
        restaurantId: restaurant._id, userId: secondCustomer._id, role: "RESTAURANT_MANAGER",
      }), 0);
      assert.equal(await RestaurantManagerAudit.countDocuments({
        restaurantId: restaurant._id, managerUserId: secondCustomer._id,
      }), 0);
    });
  } finally {
    await mongoose.disconnect();
  }
});
