import { Router } from "express";
import { z } from "zod";
import { authenticate, authorize } from "../middleware/auth.js";
import { requireCustomer } from "../middleware/principal.js";
import { asyncHandler, ok } from "../lib/http.js";
import { HttpError } from "../lib/errors.js";
import { getActiveFoodCartDto, replaceActiveFoodCart } from "../services/cart.service.js";

const router = Router();
router.get("/customer/cart", authenticate, authorize("CUSTOMER"), asyncHandler(async (req, res) => {
  const customer = await requireCustomer(req);
  ok(res, await getActiveFoodCartDto(String(customer._id)));
}));
router.put("/customer/cart", authenticate, authorize("CUSTOMER"), asyncHandler(async (req, res) => {
  const customer = await requireCustomer(req);
  const body = z.object({
    outletId: z.string().regex(/^[a-fA-F0-9]{24}$/), items: z.array(z.object({ menuItemId: z.string().regex(/^[a-fA-F0-9]{24}$/), quantity: z.number().int().min(1).max(50), instructions: z.string().max(300).optional(), options: z.array(z.string().regex(/^[a-fA-F0-9]{24}$/)).max(20).optional() })).max(30),
    cartId: z.string().uuid(), expectedVersion: z.number().int().nonnegative().safe(), replaceDifferentOutlet: z.boolean().optional(),
  }).parse(req.body);
  const idempotencyKey = String(req.header("Idempotency-Key") ?? "");
  const result = await replaceActiveFoodCart({
    customerId: String(customer._id), outletId: body.outletId, items: body.items, expectedCartId: body.cartId,
    expectedVersion: body.expectedVersion, idempotencyKey, replaceDifferentOutlet: body.replaceDifferentOutlet === true,
  });
  ok(res, result);
}));
export default router;
