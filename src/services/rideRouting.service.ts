import { haversineKm, validateCoordinate } from "../lib/distance.js";

export type RideCoordinate = { latitude: number; longitude: number };
export type RideRouteEstimate = {
  distanceKm: number;
  durationMinutes: number | null;
  distanceSource: "ROUTING_PROVIDER" | "STRAIGHT_LINE_ESTIMATE";
  provider: string;
  roadRouteVerified: boolean;
};

/**
 * Future road-routing integrations must implement this contract. The backend owns
 * selection and validation; Customer-supplied distance/duration is never accepted.
 */
export interface RideRoutingProvider {
  readonly name: string;
  estimate(input: { pickup: RideCoordinate; destination: RideCoordinate }): Promise<{
    distanceKm: number;
    durationMinutes: number;
  }>;
}

let configuredProvider: RideRoutingProvider | null = null;

/** Install a reviewed provider from server bootstrap/integration code, never from a request. */
export function configureRideRoutingProvider(provider: RideRoutingProvider | null): void {
  configuredProvider = provider;
}

export async function estimateRideRoute(input: {
  pickup: RideCoordinate;
  destination: RideCoordinate;
}): Promise<RideRouteEstimate> {
  const pickup = validateCoordinate(input.pickup, "pickup");
  const destination = validateCoordinate(input.destination, "destination");
  if (configuredProvider) {
    const result = await configuredProvider.estimate({ pickup, destination });
    if (!Number.isFinite(result.distanceKm) || result.distanceKm <= 0 || result.distanceKm > 100
      || !Number.isFinite(result.durationMinutes) || result.durationMinutes < 0 || result.durationMinutes > 24 * 60) {
      throw new Error(`Configured Ride routing provider ${configuredProvider.name} returned an invalid route estimate`);
    }
    return {
      distanceKm: Number(result.distanceKm.toFixed(3)),
      durationMinutes: Number(result.durationMinutes.toFixed(1)),
      distanceSource: "ROUTING_PROVIDER",
      provider: configuredProvider.name,
      roadRouteVerified: true,
    };
  }

  // V3.1.1 baseline has no road routing provider or credentials. This is a visibly
  // provisional straight-line estimate and must not be used as final travelled distance.
  const distanceKm = haversineKm(pickup, destination);
  return {
    distanceKm: Number(distanceKm.toFixed(3)),
    durationMinutes: null,
    distanceSource: "STRAIGHT_LINE_ESTIMATE",
    provider: "HAVERSINE_PROVISIONAL",
    roadRouteVerified: false,
  };
}
