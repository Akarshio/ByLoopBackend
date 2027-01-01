export type FoodDeliveryTerminalReason = "NO_ELIGIBLE_CAPTAIN" | "OFFER_WAVE_EXHAUSTED";

export type FoodDeliveryTerminalDecision = {
  terminal: boolean;
  attempt: number;
  maxAttempts: number;
  terminalReason: FoodDeliveryTerminalReason | null;
  infrastructureRetryRequired: boolean;
};

/**
 * Food dispatch becomes terminal only after the configured attempt budget is
 * exceeded by a completed, dependency-healthy search. Route/provider failure
 * remains retryable and must never be mislabeled as a capacity shortage.
 */
export function decideFoodDeliveryDispatchTerminal(input: {
  attempt: number;
  maxAttempts: number;
  routeFailures: number;
  reason: FoodDeliveryTerminalReason;
}): FoodDeliveryTerminalDecision {
  const attempt = Math.max(0, Math.trunc(Number(input.attempt) || 0));
  const maxAttempts = Math.max(0, Math.trunc(Number(input.maxAttempts) || 0));
  const routeFailures = Math.max(0, Math.trunc(Number(input.routeFailures) || 0));
  const infrastructureRetryRequired = routeFailures > 0;
  const terminal = attempt > maxAttempts && !infrastructureRetryRequired;
  return {
    terminal,
    attempt,
    maxAttempts,
    terminalReason: terminal ? input.reason : null,
    infrastructureRetryRequired,
  };
}
