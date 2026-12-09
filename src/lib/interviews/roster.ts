import { formatDateTimeInput } from "@/lib/shared/dates";
import type { OrganizerView } from "./types";

function csvField(value: string | number | null) {
  const text = String(value ?? "");
  return (
    '"' +
    (/^[\s]*[=+@-]|^[\t\r\n]/.test(text) ? "'" : "") +
    text.replaceAll('"', '""') +
    '"'
  );
}
export function rosterCsv(view: OrganizerView) {
  const rows: (string | number | null)[][] = [
    [
      "Name",
      "Date",
      "Start",
      "End",
      "Institute email",
      "Phone",
      "Branch",
      "Score",
      "Selection status",
    ],
  ];
  for (const { start, end, booking } of view.slots) {
    if (!booking) continue;
    const [date, time] = formatDateTimeInput(start).split("T");
    rows.push([
      booking.name,
      date,
      time,
      formatDateTimeInput(end).slice(11),
      booking.email,
      booking.phone,
      booking.branch,
      booking.score,
      booking.decision,
    ]);
  }
  return rows.map((row) => row.map(csvField).join(",")).join("\r\n") + "\r\n";
}
