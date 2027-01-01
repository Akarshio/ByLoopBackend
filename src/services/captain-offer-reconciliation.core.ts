export type CaptainOfferReconciliationStatus =
  | 'ACCEPTED'
  | 'ASSIGNED_ELSEWHERE'
  | 'EXPIRED_UNASSIGNED'
  | 'OFFER_AVAILABLE'
  | 'UNAVAILABLE';

/** Pure classification; ACCEPTED is possible only for the authenticated owner. */
export function resolveCaptainOfferReconciliation(input: {
  jobExists: boolean;
  captainId: string;
  assignedCaptainId?: string | null;
  jobStatus?: string | null;
  offerStatus: string;
  expiresAt: Date | string | number;
  nowMs?: number;
}): CaptainOfferReconciliationStatus {
  if (!input.jobExists) return 'UNAVAILABLE';
  if (input.assignedCaptainId && input.assignedCaptainId === input.captainId) return 'ACCEPTED';
  if (input.assignedCaptainId) return 'ASSIGNED_ELSEWHERE';
  if (input.jobStatus !== 'SEARCHING_CAPTAIN') return 'UNAVAILABLE';
  const expired = new Date(input.expiresAt).getTime() <= (input.nowMs ?? Date.now());
  if (expired || ['EXPIRED', 'CANCELLED', 'DECLINED'].includes(input.offerStatus)) return 'EXPIRED_UNASSIGNED';
  return 'OFFER_AVAILABLE';
}
