/**
 * POTD challenge windows and date formatting
 */

import { formatDateInput } from "@/lib/shared/dates";

/**
 * Given IST date string, compute the three window timestamps
 * Window: 12:00 AM IST (18:30 UTC prev day) -> 11:59 PM IST (18:29 UTC same day)
 * Grace:  11:59 PM IST -> 2:00 AM IST next day (20:29:59 UTC same day)
 */
export function computeWindowTimes(dateStr: string): {
  windowStart: Date;
  windowEnd: Date;
  graceEnd: Date;
} {
  const [year, month, day] = dateStr.split("-").map(Number);
  // windowStart: 12:00 AM IST = 18:30:00 UTC on the *previous* calendar day
  const windowStart = new Date(
    Date.UTC(year, month - 1, day - 1, 18, 30, 0, 0),
  );
  // windowEnd: 11:59:59 PM IST on the challenge date
  const windowEnd = new Date(Date.UTC(year, month - 1, day, 18, 29, 59, 999));
  // graceEnd: 2:00 AM IST next day (2h grace)
  const graceEnd = new Date(Date.UTC(year, month - 1, day, 20, 29, 59, 999));
  return { windowStart, windowEnd, graceEnd };
}

/**
 * Returns today + the next 10 days as IST date strings
 */
export function getAvailableDates(): string[] {
  const today = Date.now();
  return Array.from({ length: 11 }, (_, offset) =>
    formatDateInput(new Date(today + offset * 86_400_000)),
  );
}
