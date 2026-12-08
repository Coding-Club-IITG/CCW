import { createHash } from "crypto";

import { recurrenceStarts } from "@/lib/calendar/recurrence";
import {
  IST_OFFSET_MS,
  type CalendarScope,
  type EventRecurrenceType,
  type ModuleName,
} from "@/lib/constants";

const DAY_MS = 24 * 60 * 60 * 1000;

export interface CalendarSchedule {
  title: string;
  scope: CalendarScope;
  module?: ModuleName;
  allDay: boolean;
  startAt: Date;
  endAt?: Date;
  recurrenceType: EventRecurrenceType;
  recurrenceCount: number;
}

export interface CalendarOccurrence {
  index: number;
  startAt: Date;
  endAt?: Date;
}

/** All-day end dates are inclusive. A timed event without a duration is a single instant. */
export function occurrenceEndExclusive(
  startAt: Date | string,
  endAt: Date | string | undefined,
  allDay: boolean,
): number {
  const start = new Date(startAt).getTime();
  const end = endAt ? new Date(endAt).getTime() : start;
  if (allDay)
    return (
      (Math.floor((end + IST_OFFSET_MS) / DAY_MS) + 1) * DAY_MS - IST_OFFSET_MS
    );
  return Math.max(start + 1, end);
}

export function expandCalendarOccurrences(
  schedule: Pick<
    CalendarSchedule,
    "startAt" | "endAt" | "recurrenceType" | "recurrenceCount" | "allDay"
  >,
  rangeStart: Date,
  rangeEnd: Date,
): CalendarOccurrence[] {
  const duration = schedule.endAt
    ? schedule.endAt.getTime() - schedule.startAt.getTime()
    : 0;
  const occurrences: CalendarOccurrence[] = [];

  const starts = recurrenceStarts(
    schedule.startAt,
    schedule.recurrenceType,
    schedule.recurrenceCount,
  );
  for (const [index, startAt] of starts.entries()) {
    const endAt = schedule.endAt
      ? new Date(startAt.getTime() + duration)
      : undefined;
    if (
      occurrenceEndExclusive(startAt, endAt, schedule.allDay) >
        rangeStart.getTime() &&
      startAt < rangeEnd
    ) {
      occurrences.push({ index, startAt, endAt });
    }
  }

  return occurrences;
}

export function getReminderAt(occurrenceStart: Date, allDay: boolean): Date {
  if (!allDay) return new Date(occurrenceStart.getTime() - DAY_MS);

  const precedingDayInIST = new Date(
    occurrenceStart.getTime() + IST_OFFSET_MS - DAY_MS,
  );
  precedingDayInIST.setUTCHours(9, 0, 0, 0);
  return new Date(precedingDayInIST.getTime() - IST_OFFSET_MS);
}

export function buildScheduleFingerprint(schedule: CalendarSchedule): string {
  return createHash("sha256")
    .update(
      JSON.stringify({
        title: schedule.title,
        scope: schedule.scope,
        module: schedule.module ?? null,
        allDay: schedule.allDay,
        startAt: schedule.startAt.toISOString(),
        endAt: schedule.endAt?.toISOString() ?? null,
        recurrenceType: schedule.recurrenceType,
        recurrenceCount: schedule.recurrenceCount,
      }),
    )
    .digest("hex");
}
