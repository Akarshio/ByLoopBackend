export type OnboardingStatus = "APPLICATION" | "PENDING_REVIEW" | "APPROVED" | "REJECTED" | "ACTIVE";
export type OnboardingAction = "SUBMIT_REVIEW" | "APPROVE" | "REJECT" | "ACTIVATE";

const onboardingTransitions: Record<OnboardingAction, { from: OnboardingStatus; to: OnboardingStatus }> = {
  SUBMIT_REVIEW: { from: "APPLICATION", to: "PENDING_REVIEW" },
  APPROVE: { from: "PENDING_REVIEW", to: "APPROVED" },
  REJECT: { from: "PENDING_REVIEW", to: "REJECTED" },
  ACTIVATE: { from: "APPROVED", to: "ACTIVE" },
};
export function onboardingTransition(action: OnboardingAction, current: OnboardingStatus): OnboardingStatus {
  const transition = onboardingTransitions[action];
  if (transition.from !== current) throw new Error(`Invalid onboarding transition: ${current} cannot ${action}`);
  return transition.to;
}
export function canCreateOnboardingApplication(existingStatuses: readonly OnboardingStatus[]): boolean {
  return !existingStatuses.some(status => status !== "REJECTED");
}

export function isCaptainIncidentEligible(category: string, adminVerifiedCaptainResponsibility = false): boolean {
  return category === "CAPTAIN_BEHAVIOUR" || adminVerifiedCaptainResponsibility;
}

export function mayReleaseCouponReservation(input: { orderStatus: string; paymentStatus: string; gatewayOrderState: string; hasGatewayOrder: boolean; hasQrCode: boolean }): boolean {
  if (input.paymentStatus === "CAPTURED") return false;
  if (input.paymentStatus === "FAILED") return true;
  return ["CANCELLED", "REJECTED", "FAILED"].includes(input.orderStatus) &&
    !input.hasGatewayOrder && !input.hasQrCode && input.gatewayOrderState === "IDLE";
}

/** A local checkout reservation can expire only after the gateway has been
 * queried successfully and explicitly reports no captured payment. UNKNOWN is
 * never expiry evidence; a later capture after release is still reconciled. */
export function mayExpireUnpaidCouponReservation(input: {
  orderStatus: string; paymentStatus: string; providerState: string; expiresAt: Date | null | undefined; now?: Date;
}): boolean {
  const now = input.now ?? new Date();
  return input.paymentStatus !== "CAPTURED" &&
    ["PAYMENT_PENDING", "CANCELLED", "REJECTED", "FAILED"].includes(input.orderStatus) &&
    input.providerState === "PENDING" && Boolean(input.expiresAt) &&
    new Date(input.expiresAt as Date).getTime() <= now.getTime();
}
