import { HttpError } from "../lib/errors.js";
import { validateCoordinate, type Coordinate } from "../lib/distance.js";
import { parseGoogleDurationSeconds } from "../lib/foodEtaPolicy.js";

export type FoodDriveRoute = { distanceMeters: number; durationSeconds: number; travelMode: "DRIVE"; routingPreference: "TRAFFIC_AWARE" };
export type CaptainPickupRoadRoute = { distanceMeters: number; durationSeconds: number; travelMode: "DRIVE" | "TWO_WHEELER"; routingPreference: "TRAFFIC_AWARE"; encodedPolyline?: string | null };
export type GoogleFoodRouteOptions = { forceRefresh?: boolean; signal?: AbortSignal; includePolyline?: boolean };

const ROUTE_CACHE_TTL_MS = 30_000;
const ROUTE_CACHE_MAX_ENTRIES = 500;
export const GOOGLE_FOOD_ROUTE_MAX_CONCURRENCY = 16;
const GOOGLE_FOOD_ROUTE_MAX_PENDING = 4_096;
export const GOOGLE_FOOD_ROUTE_OPERATION_TIMEOUT_MS = 10_000;
const GOOGLE_ROUTES_URL = "https://routes.googleapis.com/directions/v2:computeRoutes";
const GOOGLE_ROUTES_FIELD_MASK = "routes.distanceMeters,routes.duration";
const GOOGLE_ROUTES_POLYLINE_FIELD_MASK = "routes.distanceMeters,routes.duration,routes.polyline.encodedPolyline";
const METRIC_SAMPLE_LIMIT = 2_000;

function createAbortError(message = "Food route request was cancelled"): Error {
  const error = new Error(message);
  error.name = "AbortError";
  Object.assign(error, { code: "FOOD_ROUTE_REQUEST_ABORTED" });
  return error;
}

function errorCode(error: unknown): string | undefined {
  return typeof error === "object" && error !== null && "code" in error
    ? String((error as { code?: unknown }).code ?? "") || undefined
    : undefined;
}

function recordSample(samples: number[], value: number): void {
  samples.push(Math.max(0, value));
  if (samples.length > METRIC_SAMPLE_LIMIT) samples.shift();
}

function percentile(values: number[], p: number): number | null {
  if (!values.length) return null;
  const sorted = [...values].sort((a, b) => a - b);
  const value = sorted[Math.min(sorted.length - 1, Math.max(0, Math.ceil(p * sorted.length) - 1))];
  return typeof value === "number" ? Number(value.toFixed(2)) : null;
}

function summarizeSamples(values: number[]) {
  return {
    sampleCount: values.length,
    p50: percentile(values, 0.50),
    p95: percentile(values, 0.95),
    p99: percentile(values, 0.99),
    max: values.length ? Number(Math.max(...values).toFixed(2)) : null,
  };
}

type SemaphoreWaiter = {
  resolve: (release: () => void) => void;
  reject: (error: unknown) => void;
  signal: AbortSignal;
  onAbort: () => void;
  queuedAt: number;
};

/** One process-wide permit pool shared by all client instances and endpoints. */
export class ProcessRouteSemaphore {
  private active = 0;
  private readonly waiters: SemaphoreWaiter[] = [];
  private maxActive = 0;
  private maxPending = 0;
  private rejectedPending = 0;
  private cancelledWaiters = 0;
  private queueTimeouts = 0;
  private readonly queueWaitSamples: number[] = [];

  private readonly maximumActive: number;
  private readonly maximumPending: number;
  private readonly clock: () => number;

  constructor(
    maximumActive = GOOGLE_FOOD_ROUTE_MAX_CONCURRENCY,
    maximumPending = GOOGLE_FOOD_ROUTE_MAX_PENDING,
    clock: () => number = () => performance.now(),
  ) {
    if (!Number.isInteger(maximumActive) || maximumActive < 1) throw new RangeError("maximumActive must be positive");
    if (!Number.isInteger(maximumPending) || maximumPending < 0) throw new RangeError("maximumPending cannot be negative");
    this.maximumActive = maximumActive;
    this.maximumPending = maximumPending;
    this.clock = clock;
  }

  acquire(signal?: AbortSignal): Promise<() => void> {
    if (signal?.aborted) return Promise.reject(signal.reason ?? createAbortError());
    if (this.active < this.maximumActive) {
      recordSample(this.queueWaitSamples, 0);
      this.active += 1;
      this.maxActive = Math.max(this.maxActive, this.active);
      return Promise.resolve(this.createRelease());
    }
    if (this.waiters.length >= this.maximumPending) {
      this.rejectedPending += 1;
      return Promise.reject(new HttpError(
        503,
        "Food delivery routing is temporarily busy. Please retry.",
        "FOOD_ROUTE_CAPACITY_EXCEEDED",
        { retryable: true, retryAfterSeconds: 1 },
      ));
    }

    return new Promise((resolve, reject) => {
      const waiter: SemaphoreWaiter = {
        resolve,
        reject,
        signal: signal ?? new AbortController().signal,
        onAbort: () => undefined,
        queuedAt: this.clock(),
      };
      waiter.onAbort = () => {
        const index = this.waiters.indexOf(waiter);
        if (index < 0) return; // A permit was already handed to this waiter.
        this.waiters.splice(index, 1);
        waiter.signal.removeEventListener("abort", waiter.onAbort);
        const reason = waiter.signal.reason ?? createAbortError();
        const code = errorCode(reason);
        if (code === "FOOD_ROUTE_QUEUE_TIMEOUT") this.queueTimeouts += 1;
        else this.cancelledWaiters += 1;
        recordSample(this.queueWaitSamples, this.clock() - waiter.queuedAt);
        reject(reason);
      };
      this.waiters.push(waiter);
      this.maxPending = Math.max(this.maxPending, this.waiters.length);
      signal?.addEventListener("abort", waiter.onAbort, { once: true });
      // The signal could have been aborted between the initial check and listener registration.
      if (signal?.aborted) waiter.onAbort();
    });
  }

  private createRelease(): () => void {
    let released = false;
    return () => {
      if (released) return;
      released = true;
      while (this.waiters.length) {
        const next = this.waiters.shift()!;
        next.signal.removeEventListener("abort", next.onAbort);
        if (next.signal.aborted) {
          const reason = next.signal.reason ?? createAbortError();
          const code = errorCode(reason);
          if (code === "FOOD_ROUTE_QUEUE_TIMEOUT") this.queueTimeouts += 1;
          else this.cancelledWaiters += 1;
          recordSample(this.queueWaitSamples, this.clock() - next.queuedAt);
          next.reject(reason);
          continue;
        }
        recordSample(this.queueWaitSamples, this.clock() - next.queuedAt);
        // Permit is handed directly to the next FIFO waiter; active is unchanged.
        next.resolve(this.createRelease());
        return;
      }
      this.active = Math.max(0, this.active - 1);
    };
  }

  snapshot() {
    return {
      active: this.active,
      pending: this.waiters.length,
      maxActive: this.maxActive,
      maxPending: this.maxPending,
      rejectedPending: this.rejectedPending,
      cancelledWaiters: this.cancelledWaiters,
      queueTimeouts: this.queueTimeouts,
      queueWaitMs: summarizeSamples(this.queueWaitSamples),
    };
  }
}

const processRouteSemaphore = new ProcessRouteSemaphore();
const globalProviderLatencySamples: number[] = [];
const globalRouteOperationSamples: number[] = [];
let globalProviderRequests = 0;
let globalProviderFailures = 0;
let globalRouteFailures = 0;
let globalProviderSuccesses = 0;
let globalRouteTimeouts = 0;

export function getGoogleFoodRouteRuntimeMetrics() {
  const semaphore = processRouteSemaphore.snapshot();
  return {
    providerRequests: globalProviderRequests,
    providerSuccesses: globalProviderSuccesses,
    providerFailures: globalProviderFailures,
    routeFailures: globalRouteFailures,
    routeTimeouts: globalRouteTimeouts,
    providerHttpDurationMs: summarizeSamples(globalProviderLatencySamples),
    totalRouteOperationDurationMs: summarizeSamples(globalRouteOperationSamples),
    queueWaitDurationMs: semaphore.queueWaitMs,
    activeProviderCalls: semaphore.active,
    pendingProviderWaiters: semaphore.pending,
    maximumActiveProviderCalls: semaphore.maxActive,
    maximumPendingProviderWaiters: semaphore.maxPending,
    cancelledQueueWaiters: semaphore.cancelledWaiters,
    queueTimeouts: semaphore.queueTimeouts,
    capacityRejections: semaphore.rejectedPending,
    concurrencyLimit: GOOGLE_FOOD_ROUTE_MAX_CONCURRENCY,
  };
}

function normalizeCoordinate(value: number): string {
  return value.toFixed(6);
}

function routeSemanticKey(origin: Coordinate, destination: Coordinate, travelMode: "DRIVE" | "TWO_WHEELER" = "DRIVE", includePolyline = false): string {
  return JSON.stringify({
    origin: [normalizeCoordinate(origin.latitude), normalizeCoordinate(origin.longitude)],
    destination: [normalizeCoordinate(destination.latitude), normalizeCoordinate(destination.longitude)],
    travelMode,
    routingPreference: "TRAFFIC_AWARE",
    departureTime: null,
    responseFields: includePolyline ? "ETA_AND_POLYLINE" : "ETA_ONLY",
  });
}

type SharedRouteFlight = {
  controller: AbortController;
  promise: Promise<CaptainPickupRoadRoute>;
  consumers: number;
  settled: boolean;
};

function abortReason(signal: AbortSignal): Error {
  const reason = signal.reason;
  return reason instanceof Error ? reason : createAbortError();
}

/**
 * Testable Google Routes client. Each logical request has a 10-second end-to-end
 * deadline beginning before semaphore acquisition. Identical callers share one
 * provider operation, but hold independent cancellation subscriptions.
 */
export function createGoogleFoodRoutesClient(input: {
  apiKey: () => string;
  fetchImpl?: typeof fetch;
  now?: () => number;
  operationTimeoutMs?: number;
}) {
  const fetchImpl = input.fetchImpl ?? fetch;
  const now = input.now ?? Date.now;
  const operationTimeoutMs = input.operationTimeoutMs ?? GOOGLE_FOOD_ROUTE_OPERATION_TIMEOUT_MS;
  const routeCache = new Map<string, { route: CaptainPickupRoadRoute; expiresAt: number }>();
  const inFlightRequests = new Map<string, SharedRouteFlight>();
  const latestRequestByKey = new Map<string, number>();
  let requestSequence = 0;
  let cacheHits = 0;
  let cacheMisses = 0;
  let inFlightJoins = 0;
  let forceRefreshCount = 0;

  async function requestRoute(
    cacheKey: string,
    origin: Coordinate,
    destination: Coordinate,
    apiKey: string,
    controller: AbortController,
    requestId: number,
    travelMode: "DRIVE" | "TWO_WHEELER",
    includePolyline: boolean,
  ): Promise<CaptainPickupRoadRoute> {
    const operationStartedAt = performance.now();
    const deadlineAt = now() + operationTimeoutMs;
    let phase: "QUEUE" | "PROVIDER" = "QUEUE";
    let providerStarted = false;
    let release: (() => void) | undefined;
    const deadlineTimer = setTimeout(() => {
      const timeoutError = new HttpError(
        503,
        "Food delivery routing is temporarily overloaded. Please retry.",
        phase === "QUEUE" ? "FOOD_ROUTE_QUEUE_TIMEOUT" : "FOOD_ROUTE_OPERATION_TIMEOUT",
        { retryable: true, retryAfterSeconds: 1 },
      );
      globalRouteTimeouts += 1;
      controller.abort(timeoutError);
    }, operationTimeoutMs);

    latestRequestByKey.set(cacheKey, requestId);
    try {
      release = await processRouteSemaphore.acquire(controller.signal);
      phase = "PROVIDER";
      if (controller.signal.aborted) throw abortReason(controller.signal);
      const remainingBudgetMs = Math.floor(deadlineAt - now());
      if (remainingBudgetMs <= 0) {
        const timeoutError = new HttpError(503, "Food delivery routing exceeded its operation deadline. Please retry.", "FOOD_ROUTE_OPERATION_TIMEOUT", { retryable: true, retryAfterSeconds: 1 });
        globalRouteTimeouts += 1;
        throw timeoutError;
      }

      providerStarted = true;
      globalProviderRequests += 1;
      const providerStartedAt = performance.now();
      let response: Response;
      const providerSignal = AbortSignal.any([controller.signal, AbortSignal.timeout(remainingBudgetMs)]);
      try {
        response = await fetchImpl(GOOGLE_ROUTES_URL, {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            "X-Goog-Api-Key": apiKey,
            "X-Goog-FieldMask": includePolyline ? GOOGLE_ROUTES_POLYLINE_FIELD_MASK : GOOGLE_ROUTES_FIELD_MASK,
          },
          body: JSON.stringify({
            origin: { location: { latLng: { latitude: origin.latitude, longitude: origin.longitude } } },
            destination: { location: { latLng: { latitude: destination.latitude, longitude: destination.longitude } } },
            travelMode,
            routingPreference: "TRAFFIC_AWARE",
          }),
          signal: providerSignal,
        });
      } catch (error) {
        recordSample(globalProviderLatencySamples, performance.now() - providerStartedAt);
        if (controller.signal.aborted) throw abortReason(controller.signal);
        if (providerSignal.aborted) {
          globalRouteTimeouts += 1;
          throw new HttpError(503, "Food delivery routing exceeded its operation deadline. Please retry.", "FOOD_ROUTE_OPERATION_TIMEOUT", { retryable: true, retryAfterSeconds: 1 });
        }
        throw new HttpError(503, "Unable to calculate the food delivery road route. Please retry.", "FOOD_ROUTE_UNAVAILABLE");
      }
      recordSample(globalProviderLatencySamples, performance.now() - providerStartedAt);
      if (controller.signal.aborted) throw abortReason(controller.signal);
      if (!response.ok) {
        throw new HttpError(503, "Google Routes could not calculate this delivery route. Please retry.", "FOOD_ROUTE_UNAVAILABLE", { providerStatus: response.status });
      }
      let payload: any;
      try { payload = await response.json(); }
      catch { throw new HttpError(503, "Google Routes returned an unreadable response", "FOOD_ROUTE_INVALID"); }
      if (controller.signal.aborted) throw abortReason(controller.signal);
      const route = payload?.routes?.[0];
      const distanceMeters = Number(route?.distanceMeters);
      if (!Number.isFinite(distanceMeters) || distanceMeters <= 0 || distanceMeters > 200000) {
        throw new HttpError(503, "No valid driving route is available for this address", "FOOD_ROUTE_UNAVAILABLE");
      }
      let durationSeconds: number;
      try { durationSeconds = parseGoogleDurationSeconds(route?.duration); }
      catch { throw new HttpError(503, "Google Routes returned an invalid travel duration", "FOOD_ROUTE_INVALID"); }
      const encodedPolyline = includePolyline && typeof route?.polyline?.encodedPolyline === "string" ? route.polyline.encodedPolyline : null;
      const result: CaptainPickupRoadRoute = { distanceMeters, durationSeconds, travelMode, routingPreference: "TRAFFIC_AWARE", ...(includePolyline ? { encodedPolyline } : {}) };

      if (latestRequestByKey.get(cacheKey) === requestId && !controller.signal.aborted) {
        routeCache.delete(cacheKey);
        routeCache.set(cacheKey, { route: result, expiresAt: now() + ROUTE_CACHE_TTL_MS });
        latestRequestByKey.delete(cacheKey);
      }
      if (routeCache.size > ROUTE_CACHE_MAX_ENTRIES) {
        const current = now();
        for (const [key, entry] of routeCache) if (entry.expiresAt <= current) routeCache.delete(key);
        while (routeCache.size > ROUTE_CACHE_MAX_ENTRIES) {
          const oldest = routeCache.keys().next().value as string | undefined;
          if (oldest === undefined) break;
          routeCache.delete(oldest);
        }
      }
      globalProviderSuccesses += 1;
      return result;
    } catch (error) {
      const code = errorCode(error);
      if (code !== "FOOD_ROUTE_REQUEST_ABORTED") {
        globalRouteFailures += 1;
        if (providerStarted) globalProviderFailures += 1;
      }
      if (latestRequestByKey.get(cacheKey) === requestId) latestRequestByKey.delete(cacheKey);
      throw error;
    } finally {
      clearTimeout(deadlineTimer);
      if (release) release();
      recordSample(globalRouteOperationSamples, performance.now() - operationStartedAt);
    }
  }

  function subscribeToFlight(flight: SharedRouteFlight, signal?: AbortSignal): Promise<CaptainPickupRoadRoute> {
    if (signal?.aborted) return Promise.reject(abortReason(signal));
    flight.consumers += 1;
    return new Promise((resolve, reject) => {
      let active = true;
      const releaseConsumer = () => {
        if (!active) return;
        active = false;
        signal?.removeEventListener("abort", onAbort);
        flight.consumers = Math.max(0, flight.consumers - 1);
        if (flight.consumers === 0 && !flight.settled && !flight.controller.signal.aborted) {
          flight.controller.abort(createAbortError("No active callers remain for this shared route request"));
        }
      };
      const onAbort = () => {
        const error = signal ? abortReason(signal) : createAbortError();
        releaseConsumer();
        reject(error);
      };
      signal?.addEventListener("abort", onAbort, { once: true });
      if (signal?.aborted) {
        onAbort();
        return;
      }
      flight.promise.then(
        route => {
          if (signal?.aborted) onAbort();
          else { releaseConsumer(); resolve(route); }
        },
        error => { releaseConsumer(); reject(error); },
      );
    });
  }

  function createFlight(cacheKey: string, origin: Coordinate, destination: Coordinate, apiKey: string, travelMode: "DRIVE" | "TWO_WHEELER", includePolyline: boolean): SharedRouteFlight {
    const controller = new AbortController();
    const flight: SharedRouteFlight = { controller, promise: Promise.resolve(null as unknown as CaptainPickupRoadRoute), consumers: 0, settled: false };
    const requestId = ++requestSequence;
    flight.promise = requestRoute(cacheKey, origin, destination, apiKey, controller, requestId, travelMode, includePolyline).finally(() => {
      flight.settled = true;
    });
    // Attach cleanup immediately so a flight that loses every caller cannot
    // leave a rejected promise unhandled or occupy the map after settling.
    void flight.promise.then(
      () => { if (inFlightRequests.get(cacheKey) === flight) inFlightRequests.delete(cacheKey); },
      () => { if (inFlightRequests.get(cacheKey) === flight) inFlightRequests.delete(cacheKey); },
    );
    return flight;
  }

  async function getRoute(
    originInput: Coordinate,
    destinationInput: Coordinate,
    travelMode: "DRIVE" | "TWO_WHEELER",
    options: GoogleFoodRouteOptions = {},
  ): Promise<CaptainPickupRoadRoute> {
    if (options.signal?.aborted) throw abortReason(options.signal);
    const origin = validateCoordinate(originInput, "Captain pickup origin coordinates");
    const destination = validateCoordinate(destinationInput, "pickup destination coordinates");
    const apiKey = input.apiKey().trim();
    if (!apiKey) throw new HttpError(503, "Google road routing is not configured. Please retry later.", "FOOD_ROUTE_UNAVAILABLE");

    const includePolyline = options.includePolyline === true;
    const cacheKey = routeSemanticKey(origin, destination, travelMode, includePolyline);
    const currentTime = now();
    if (!options.forceRefresh) {
      const cached = routeCache.get(cacheKey);
      if (cached && cached.expiresAt > currentTime) {
        if (options.signal?.aborted) throw abortReason(options.signal);
        cacheHits += 1;
        routeCache.delete(cacheKey);
        routeCache.set(cacheKey, cached);
        return cached.route;
      }
      if (cached) routeCache.delete(cacheKey);
    } else {
      forceRefreshCount += 1;
    }

    if (options.forceRefresh) {
      cacheMisses += 1;
      const flight = createFlight(cacheKey, origin, destination, apiKey, travelMode, includePolyline);
      return subscribeToFlight(flight, options.signal);
    }

    let flight = inFlightRequests.get(cacheKey);
    if (flight?.controller.signal.aborted) {
      if (inFlightRequests.get(cacheKey) === flight) inFlightRequests.delete(cacheKey);
      flight = undefined;
    }
    if (flight) inFlightJoins += 1;
    else {
      cacheMisses += 1;
      flight = createFlight(cacheKey, origin, destination, apiKey, travelMode, includePolyline);
      inFlightRequests.set(cacheKey, flight);
    }
    return subscribeToFlight(flight, options.signal);
  }

  async function getFoodDriveRoute(originInput: Coordinate, destinationInput: Coordinate, options: GoogleFoodRouteOptions = {}): Promise<FoodDriveRoute> {
    const route = await getRoute(originInput, destinationInput, "DRIVE", options);
    return { ...route, travelMode: "DRIVE" };
  }

  async function getCaptainPickupRoute(
    originInput: Coordinate,
    destinationInput: Coordinate,
    travelMode: "DRIVE" | "TWO_WHEELER",
    options: GoogleFoodRouteOptions = {},
  ): Promise<CaptainPickupRoadRoute> {
    return getRoute(originInput, destinationInput, travelMode, options);
  }

  function clearCache(): void {
    routeCache.clear();
    latestRequestByKey.clear();
    inFlightRequests.clear();
  }

  function getMetrics() {
    return {
      cacheHits,
      cacheMisses,
      inFlightJoins,
      forceRefreshCount,
      cacheEntries: routeCache.size,
      inFlightRequests: inFlightRequests.size,
      provider: getGoogleFoodRouteRuntimeMetrics(),
    };
  }

  return { getFoodDriveRoute, getCaptainPickupRoute, clearCache, getMetrics };
}
