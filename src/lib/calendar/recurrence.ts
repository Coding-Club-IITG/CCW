import { IST_OFFSET_MS, type EventRecurrenceType } from "@/lib/constants";

/** Calendar and iCalendar monthly rules skip months without the requested day */
export function recurrenceStarts(
  start: Date,
  type: EventRecurrenceType = "none",
  count = 1,
): Date[] {
  const dates = [start];
  if (
    type === "none" ||
    !Number.isFinite(start.getTime()) ||
    !Number.isFinite(count)
  )
    return dates;
  const localStart = new Date(start.getTime() + IST_OFFSET_MS);
  for (let index = 1; dates.length < count; index++) {
    const day = new Date(localStart);
    if (type === "monthly") {
      day.setUTCMonth(localStart.getUTCMonth() + index);
      if (!Number.isFinite(day.getTime())) break;
      if (day.getUTCDate() !== localStart.getUTCDate()) continue;
    } else {
      const interval = type === "daily" ? 1 : type === "weekly" ? 7 : 14;
      day.setUTCDate(localStart.getUTCDate() + interval * index);
    }
    dates.push(new Date(day.getTime() - IST_OFFSET_MS));
  }
  return dates;
}
