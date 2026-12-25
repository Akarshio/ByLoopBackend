/** Pure accounting rules for restaurant weekly settlements. All values are paise. */
export type SettlementOrderInput = {
  subtotalPaise: number;
  discountPaise: number;
  discountFundingSource?: "PLATFORM" | "RESTAURANT" | "NONE";
  restaurantFundedDiscountPaise?: number;
  customerDeliveryChargePaise: number;
  parcelFarePaise: number;
  captainCollectionPaise: number;
};

export function calculateRestaurantSettlementLine(order: SettlementOrderInput) {
  const subtotal = Number(order.subtotalPaise ?? 0);
  const discount = Number(order.discountPaise ?? 0);
  const delivery = Number(order.customerDeliveryChargePaise ?? 0);
  const parcelFare = Number(order.parcelFarePaise ?? 0);
  const captainCollection = Number(order.captainCollectionPaise ?? 0);
  const restaurantDiscount = order.restaurantFundedDiscountPaise == null
    ? (order.discountFundingSource === "RESTAURANT" ? discount : 0)
    : Number(order.restaurantFundedDiscountPaise);
  if (![subtotal, discount, delivery, restaurantDiscount, parcelFare, captainCollection].every(Number.isSafeInteger) ||
      subtotal < 0 || discount < 0 || delivery < 0 || restaurantDiscount < 0 || parcelFare < 0 || captainCollection < 0 ||
      restaurantDiscount > discount || discount > subtotal || captainCollection !== parcelFare + delivery) {
    throw new Error("Invalid order accounting snapshot for settlement");
  }
  const platformDiscount = discount - restaurantDiscount;
  // P and P+D are Captain-collection values and are intentionally NOT deducted here.
  const payable = subtotal - restaurantDiscount + delivery;
  return {
    itemSubtotalPaise: subtotal,
    discountPaise: discount,
    restaurantFundedDiscountPaise: restaurantDiscount,
    platformFundedDiscountPaise: platformDiscount,
    deliveryChargePaise: delivery,
    parcelFarePaise: parcelFare,
    captainCollectionPaise: captainCollection,
    payablePaise: payable,
  };
}

export function deriveSettlementStatus(paidAmountPaise: number, payablePaise: number) {
  if (!Number.isSafeInteger(paidAmountPaise) || !Number.isSafeInteger(payablePaise) || paidAmountPaise < 0 || payablePaise <= 0 || paidAmountPaise > payablePaise) {
    throw new Error("Invalid restaurant settlement payment balance");
  }
  if (paidAmountPaise === payablePaise) return "PAID" as const;
  if (paidAmountPaise > 0) return "PARTIALLY_PAID" as const;
  return "PENDING_MANUAL_SETTLEMENT" as const;
}

export function isManualResolutionEligible(order: { orderStatus: string; paymentStatus: string; settlementResolutionStatus: string }) {
  return ["CANCELLED", "REJECTED"].includes(order.orderStatus) && order.paymentStatus === "PAID" && order.settlementResolutionStatus === "ON_HOLD";
}


export function calculateSettlementTotals(
  lines: Array<ReturnType<typeof calculateRestaurantSettlementLine>>,
  deductions: Array<{ reason: string; amountPaise: number }>,
) {
  const itemSubtotalPaise = lines.reduce((sum, line) => sum + line.itemSubtotalPaise, 0);
  const restaurantFundedDiscountPaise = lines.reduce((sum, line) => sum + line.restaurantFundedDiscountPaise, 0);
  const platformFundedDiscountPaise = lines.reduce((sum, line) => sum + line.platformFundedDiscountPaise, 0);
  const deliveryChargeCreditPaise = lines.reduce((sum, line) => sum + line.deliveryChargePaise, 0);
  const grossPayablePaise = lines.reduce((sum, line) => sum + line.payablePaise, 0);
  const deductionsTotalPaise = deductions.reduce((sum, item) => {
    if (!Number.isSafeInteger(item.amountPaise) || item.amountPaise <= 0 || !item.reason.trim()) throw new Error("Invalid explicit settlement deduction");
    return sum + item.amountPaise;
  }, 0);
  if (deductionsTotalPaise > grossPayablePaise) throw new Error("Settlement deductions exceed restaurant payable");
  const payablePaise = grossPayablePaise - deductionsTotalPaise;
  return { itemSubtotalPaise, restaurantFundedDiscountPaise, platformFundedDiscountPaise, deliveryChargeCreditPaise, deductionsTotalPaise, grossPayablePaise, payablePaise };
}
