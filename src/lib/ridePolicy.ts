import { HttpError } from "./errors.js";

export const ACTIVE_RIDE_STATUSES = [
  "REQUESTED", "SEARCHING_CAPTAIN", "CAPTAIN_ACCEPTED", "CAPTAIN_ARRIVING", "CAPTAIN_ARRIVED", "RIDE_STARTED",
] as const;
export const TERMINAL_RIDE_STATUSES = ["RIDE_COMPLETED", "CANCELLED", "NO_CAPTAIN", "EXPIRED"] as const;

export function isActiveRideStatus(status: string): boolean {
  return (ACTIVE_RIDE_STATUSES as readonly string[]).includes(status);
}

export function isTerminalRideStatus(status: string): boolean {
  return (TERMINAL_RIDE_STATUSES as readonly string[]).includes(status);
}

export function isValidCaptainUpiId(value: string): boolean {
  const upiId = value.trim();
  return upiId.length <= 100 && /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}@[A-Za-z0-9][A-Za-z0-9.-]{1,31}$/.test(upiId)
    && !upiId.includes("..") && !upiId.endsWith(".") && !upiId.includes("@.") && !upiId.includes(".@");
}

export function validateRideTimeWindows(windows: Array<{ daysOfWeek: number[]; startMinute: number; endMinute: number }>): void {
  const intervals: Array<Array<{ start: number; end: number; index: number }>> = Array.from({ length: 7 }, () => []);
  windows.forEach((window, index) => {
    if (!Array.isArray(window.daysOfWeek) || window.daysOfWeek.length === 0 || window.daysOfWeek.some((day) => !Number.isInteger(day) || day < 0 || day > 6)
      || !Number.isInteger(window.startMinute) || window.startMinute < 0 || window.startMinute > 1439
      || !Number.isInteger(window.endMinute) || window.endMinute < 0 || window.endMinute > 1439
      || window.startMinute === window.endMinute) {
      throw new HttpError(400, "Ride time window has invalid days or time boundaries", "INVALID_RIDE_TIME_WINDOW", { rule: index });
    }
    for (const day of new Set(window.daysOfWeek)) {
      if (window.startMinute < window.endMinute) intervals[day]!.push({ start: window.startMinute, end: window.endMinute, index });
      else {
        intervals[day]!.push({ start: window.startMinute, end: 1440, index });
        intervals[(day + 1) % 7]!.push({ start: 0, end: window.endMinute, index });
      }
    }
  });
  for (const dayIntervals of intervals) {
    dayIntervals.sort((a, b) => a.start - b.start);
    for (let i = 1; i < dayIntervals.length; i += 1) {
      const previous = dayIntervals[i - 1]!;
      const current = dayIntervals[i]!;
      if (current.start < previous.end) throw new HttpError(400, "Ride time pricing windows overlap in the business timezone", "OVERLAPPING_RIDE_TIME_WINDOWS", { firstRule: previous.index, secondRule: current.index });
    }
  }
}

export function getZonedWeekdayMinute(at: Date, timeZone: string): { day: number; minuteOfDay: number } {
  const parts = new Intl.DateTimeFormat("en-US", {
    timeZone, weekday: "short", hour: "2-digit", minute: "2-digit", hourCycle: "h23",
  }).formatToParts(at);
  const get = (type: string) => parts.find((part) => part.type === type)?.value ?? "0";
  const weekdayIndex: Record<string, number> = { Sun: 0, Mon: 1, Tue: 2, Wed: 3, Thu: 4, Fri: 5, Sat: 6 };
  return { day: weekdayIndex[get("weekday")] ?? 0, minuteOfDay: Number(get("hour")) * 60 + Number(get("minute")) };
}

export function findRideTimeWindowAt<T extends { daysOfWeek: number[]; startMinute: number; endMinute: number }>(windows: T[], at: Date, timeZone: string): T | undefined {
  const { day, minuteOfDay } = getZonedWeekdayMinute(at, timeZone);
  return windows.find((window) => {
    if (window.startMinute < window.endMinute) return window.daysOfWeek.includes(day) && minuteOfDay >= window.startMinute && minuteOfDay < window.endMinute;
    if (window.startMinute > window.endMinute) {
      const previousDay = (day + 6) % 7;
      return (window.daysOfWeek.includes(day) && minuteOfDay >= window.startMinute)
        || (window.daysOfWeek.includes(previousDay) && minuteOfDay < window.endMinute);
    }
    return false;
  });
}
