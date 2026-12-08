import { formatDate, formatDateTime } from "@/lib/shared/dates";

type DateValue = Date | string;

function validDate(value: DateValue) {
  const date = value instanceof Date ? value : new Date(value);
  return Number.isNaN(date.getTime()) ? null : date;
}

export function formatEventDate(
  startValue: DateValue,
  endValue?: DateValue,
  allDay = true,
) {
  const startDate = validDate(startValue);
  const endDate = endValue ? validDate(endValue) : null;
  if (!startDate) return "Date unavailable";

  const formatter = allDay ? formatDate : formatDateTime;
  const start = formatter(startDate);
  return endDate ? `${start} - ${formatter(endDate)}` : start;
}
