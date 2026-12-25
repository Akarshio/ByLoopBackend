import { HttpError } from "./errors.js";

export interface Coordinate { latitude: number; longitude: number }
export const validateCoordinate = (value: unknown, field = "location"): Coordinate => {
  const item = value as Partial<Coordinate> | null;
  if (!item || !Number.isFinite(item.latitude) || !Number.isFinite(item.longitude) ||
      item.latitude! < -90 || item.latitude! > 90 || item.longitude! < -180 || item.longitude! > 180) {
    throw new HttpError(400, `${field} must contain valid latitude and longitude`, "INVALID_COORDINATES");
  }
  return { latitude: item.latitude!, longitude: item.longitude! };
};

const radians = (degrees: number) => degrees * Math.PI / 180;
export const haversineKm = (a: Coordinate, b: Coordinate): number => {
  const earthRadiusKm = 6371.0088;
  const dLat = radians(b.latitude - a.latitude);
  const dLon = radians(b.longitude - a.longitude);
  const lat1 = radians(a.latitude);
  const lat2 = radians(b.latitude);
  const h = Math.sin(dLat / 2) ** 2 + Math.cos(lat1) * Math.cos(lat2) * Math.sin(dLon / 2) ** 2;
  return 2 * earthRadiusKm * Math.asin(Math.min(1, Math.sqrt(h)));
};
