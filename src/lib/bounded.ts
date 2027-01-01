/**
 * Ordered bounded-concurrency mapper. It creates only `concurrency` worker
 * promises, stops scheduling after the first failure, and propagates cancellation
 * into nested pools. Results retain the input order.
 */
export async function mapWithConcurrency<T, R>(
  items: readonly T[],
  concurrency: number,
  mapper: (item: T, index: number, signal: AbortSignal) => Promise<R> | R,
  externalSignal?: AbortSignal,
): Promise<R[]> {
  if (!Number.isInteger(concurrency) || concurrency < 1) throw new RangeError("concurrency must be a positive integer");
  if (externalSignal?.aborted) throw externalSignal.reason ?? createAbortError();
  if (items.length === 0) return [];

  const localController = new AbortController();
  const signal = externalSignal
    ? AbortSignal.any([externalSignal, localController.signal])
    : localController.signal;
  const results = new Array<R>(items.length);
  let cursor = 0;
  let failed = false;
  let failure: unknown;
  const workerCount = Math.min(items.length, concurrency);

  const worker = async () => {
    while (!failed && !signal.aborted) {
      const index = cursor++;
      if (index >= items.length) return;
      try {
        results[index] = await mapper(items[index]!, index, signal);
      } catch (error) {
        if (!failed) {
          failed = true;
          failure = error;
        }
        if (!localController.signal.aborted) localController.abort(error);
        return;
      }
    }
  };

  await Promise.all(Array.from({ length: workerCount }, () => worker()));
  if (failed) throw failure;
  if (externalSignal?.aborted) throw externalSignal.reason ?? createAbortError();
  if (signal.aborted) throw signal.reason ?? createAbortError();
  return results;
}

function createAbortError(): Error {
  const error = new Error("Operation was cancelled");
  error.name = "AbortError";
  return error;
}
