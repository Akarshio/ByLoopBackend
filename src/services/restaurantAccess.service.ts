import type { ClientSession } from "mongoose";
import { RestaurantOutlet, RestaurantStaff } from "../models/index.js";
import { hasRestaurantWideAccess, type RestaurantAccessActor } from "../lib/restaurantAccessPolicy.js";
export { hasRestaurantWideAccess } from "../lib/restaurantAccessPolicy.js";

export type RestaurantStaffAccess = RestaurantAccessActor & { _id?: unknown; restaurantId: unknown };

/** Resolve access from the live outlet collection on every request. Managers are
 * always restricted to explicitly assigned active outlets; an old JWT list or
 * a legacy restaurantWideAccess flag can never widen their scope. */
export async function getAuthorizedRestaurantOutletIds(staff: RestaurantStaffAccess): Promise<string[]> {
  if (hasRestaurantWideAccess(staff)) {
    const outlets = await RestaurantOutlet.find({ restaurantId: staff.restaurantId, active: true }).select("_id").lean();
    const outletIds = outlets.map((outlet: any) => String(outlet._id));
    if (staff._id) {
      await RestaurantStaff.updateOne(
        { _id: staff._id, active: true, role: "RESTAURANT_OWNER" },
        { $set: { restaurantWideAccess: true, outletIds: outlets.map((outlet: any) => outlet._id) } },
      );
    }
    return outletIds;
  }
  const assigned = (staff.outletIds ?? []).map(String);
  if (!assigned.length) return [];
  const outlets = await RestaurantOutlet.find({ restaurantId: staff.restaurantId, active: true, _id: { $in: assigned } }).select("_id").lean();
  return outlets.map((outlet: any) => String(outlet._id));
}

/** Keep Owner's materialized active-outlet assignment in sync when outlets change. */
export async function syncRestaurantOwnerOutletAssignment(restaurantId: unknown, outletId: unknown, active: boolean, session?: ClientSession) {
  const update: Record<string, any> = active
    ? { $set: { restaurantWideAccess: true }, $addToSet: { outletIds: outletId } }
    : { $set: { restaurantWideAccess: true }, $pull: { outletIds: outletId } };
  return RestaurantStaff.updateMany({ restaurantId, role: "RESTAURANT_OWNER", active: true }, update, session ? { session } : {});
}

export async function syncRestaurantOwnerActiveOutlets(restaurantId: unknown, session?: ClientSession) {
  const query = RestaurantOutlet.find({ restaurantId, active: true }).select("_id");
  if (session) query.session(session);
  const outlets = await query.lean();
  return RestaurantStaff.updateMany(
    { restaurantId, role: "RESTAURANT_OWNER" },
    { $set: { restaurantWideAccess: true, outletIds: outlets.map((outlet: any) => outlet._id) } },
    session ? { session } : {},
  );
}
