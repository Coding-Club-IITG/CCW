/**
 * Shared event status computation used across public, detail, and admin pages.
 */

import type { EventRecurrenceType, EventStatus } from "@/lib/constants";
import { recurrenceStarts } from "@/lib/calendar/recurrence";
import { formatDateInput } from "@/lib/shared/dates";

export function getEventStatus(
  startDate: Date | string,
  endDate?: Date | string,
  recurrenceType?: EventRecurrenceType,
  recurrenceCount?: number,
): EventStatus {
  const start = new Date(startDate);
  const lastStart = recurrenceStarts(start, recurrenceType, recurrenceCount).at(
    -1,
  )!;
  const duration = endDate ? new Date(endDate).getTime() - start.getTime() : 0;
  const todayStart = formatDateInput(new Date());
  const eventStart = formatDateInput(startDate);
  const eventEnd = formatDateInput(new Date(lastStart.getTime() + duration));

  if (todayStart < eventStart) return "Upcoming";
  if (todayStart > eventEnd) return "Completed";
  return "Ongoing";
}
