import { APP_TIME_ZONE } from "@/lib/constants";

const dayMonthFormatter = new Intl.DateTimeFormat("en-IN", {
  day: "numeric",
  month: "short",
  timeZone: APP_TIME_ZONE,
});

export function formatDayMonth(
  date: Date | string | number,
  weekday?: "short" | "long",
) {
  const formatter = weekday
    ? new Intl.DateTimeFormat("en-IN", {
        day: "numeric",
        month: "short",
        weekday,
        timeZone: APP_TIME_ZONE,
      })
    : dayMonthFormatter;
  return formatter.format(new Date(date));
}

const timeFormatter = new Intl.DateTimeFormat("en-IN", {
  hour: "numeric",
  minute: "2-digit",
  timeZone: APP_TIME_ZONE,
});

export function formatTime(date: Date | string) {
  return timeFormatter.format(new Date(date)).toLowerCase();
}

/** Day, full month and year in IST, Eg. "17 August 2026" */
export function formatDate(date: Date | string) {
  return new Intl.DateTimeFormat("en-IN", {
    day: "numeric",
    month: "long",
    year: "numeric",
    timeZone: APP_TIME_ZONE,
  }).format(new Date(date));
}

/** Day, short month and year in IST, Eg. "17 Aug 2026" */
export function formatShortDate(date?: Date | string | null) {
  if (!date) return "";
  return new Intl.DateTimeFormat("en-IN", {
    day: "numeric",
    month: "short",
    year: "numeric",
    timeZone: APP_TIME_ZONE,
  }).format(new Date(date));
}

/** Date and time in IST, Eg. "17 Aug 2026, 9:30 pm" */
export function formatDateTime(date?: Date | string | null) {
  if (!date) return "";
  return new Intl.DateTimeFormat("en-IN", {
    day: "numeric",
    month: "short",
    year: "numeric",
    hour: "numeric",
    minute: "2-digit",
    timeZone: APP_TIME_ZONE,
  }).format(new Date(date));
}

/** Day, short month and time in IST without a year, Eg. "17 Aug, 9:30 pm" */
export function formatDayTime(date?: Date | string | null) {
  if (!date) return "";
  return new Intl.DateTimeFormat("en-IN", {
    day: "numeric",
    month: "short",
    hour: "numeric",
    minute: "2-digit",
    timeZone: APP_TIME_ZONE,
  }).format(new Date(date));
}

/** Short month and year, Eg. "Aug 2024" */
export function formatMonthYear(date?: Date | string | null) {
  if (!date) return "";
  return new Intl.DateTimeFormat("en-IN", {
    month: "short",
    year: "numeric",
    timeZone: "UTC",
  }).format(new Date(date));
}

/** ISO calendar date in IST for date inputs and day comparisons */
const dateInputFormatter = new Intl.DateTimeFormat("en-CA", {
  year: "numeric",
  month: "2-digit",
  day: "2-digit",
  timeZone: APP_TIME_ZONE,
});
export function formatDateInput(date: Date | string): string {
  const parts = dateInputFormatter.formatToParts(new Date(date));
  const part = (name: Intl.DateTimeFormatPartTypes) =>
    parts.find((p) => p.type === name)!.value;
  return `${part("year")}-${part("month")}-${part("day")}`;
}

const timeInputFormatter = new Intl.DateTimeFormat("en-GB", {
  hour: "2-digit",
  minute: "2-digit",
  hourCycle: "h23",
  timeZone: APP_TIME_ZONE,
});

export function formatTimeInput(date: Date | string): string {
  return timeInputFormatter.format(new Date(date));
}

/** Datetime-local value in IST, independent of the browser timezone */
export function formatDateTimeInput(date: Date | string): string {
  return formatDateInput(date) + "T" + formatTimeInput(date);
}

/** Interpret a datetime-local field as an IST schedule */
export function parseDateTimeInput(value: string): Date | null {
  if (!/^\d{4}-\d{2}-\d{2}T([01]\d|2[0-3]):[0-5]\d$/.test(value)) return null;
  const parsed = new Date(`${value}:00.000+05:30`);
  if (Number.isNaN(parsed.getTime())) return null;
  return formatDateInput(parsed) === value.slice(0, 10) ? parsed : null;
}

const numericDateFormatter = new Intl.DateTimeFormat("en-GB", {
  day: "2-digit",
  month: "2-digit",
  year: "numeric",
  timeZone: APP_TIME_ZONE,
});

export function formatNumericDate(date: Date | string): string {
  return numericDateFormatter.format(new Date(date));
}

/** Parse a DD/MM/YYYY date and a 24hr clock time in IST */
export function parseDayFirstDateTime(date: string, time: string): Date | null {
  const match = /^(\d{2})\/(\d{2})\/(\d{4})$/.exec(date.trim());
  return match
    ? parseDateTimeInput(`${match[3]}-${match[2]}-${match[1]}T${time}`)
    : null;
}

export function formatRemainingTime(
  totalSeconds: number,
  includeHours = false,
): string {
  const clampedSeconds = Math.max(0, Math.floor(totalSeconds));
  const minutes = Math.floor(clampedSeconds / 60);
  const hours = Math.floor(minutes / 60);
  const seconds = clampedSeconds % 60;

  const parts = [includeHours ? minutes % 60 : minutes, seconds];
  if (includeHours) parts.unshift(hours);

  return parts.map((part) => part.toString().padStart(2, "0")).join(":");
}
