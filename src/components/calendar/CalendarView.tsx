import Link from "next/link";

import { occurrenceEndExclusive } from "@/lib/calendar/schedule";

import {
  formatDateInput,
  formatDayMonth,
  formatTime,
} from "@/lib/shared/dates";

import type { CalendarEventView, CalendarOccurrenceView } from "./types";
import styles from "./CalendarView.module.scss";

interface Props {
  initialMonth: string;
  events: CalendarEventView[];
}

function monthKey(year: number, month: number) {
  const date = new Date(Date.UTC(year, month, 1));
  return `${date.getUTCFullYear()}-${String(date.getUTCMonth() + 1).padStart(2, "0")}`;
}

function occurrenceDateKeys(
  occurrence: CalendarOccurrenceView,
  allDay: boolean,
) {
  const start = formatDateInput(occurrence.startAt);
  const end = formatDateInput(
    new Date(
      occurrenceEndExclusive(occurrence.startAt, occurrence.endAt, allDay) - 1,
    ),
  );
  const keys: string[] = [];
  const cursor = new Date(`${start}T00:00:00.000Z`);
  const last = new Date(`${end}T00:00:00.000Z`);
  while (cursor <= last) {
    keys.push(cursor.toISOString().slice(0, 10));
    cursor.setUTCDate(cursor.getUTCDate() + 1);
  }
  return keys;
}

function EventLink({
  event,
  occurrence,
  compact = false,
}: {
  event: CalendarEventView;
  occurrence: CalendarOccurrenceView;
  compact?: boolean;
}) {
  return (
    <Link
      href={`/internal/calendar/${event._id}`}
      className={compact ? styles.compactEvent : styles.upcomingEvent}
      aria-label={`${event.title}, ${event.module ?? "General"}`}
    >
      <span className={styles.eventTitle}>{event.title}</span>
      {!compact && (
        <>
          <span className={styles.eventMeta}>
            {formatDayMonth(occurrence.startAt, "short")} ·{" "}
            {event.allDay ? "All day" : formatTime(occurrence.startAt)}
            {event.location ? ` · ${event.location}` : ""}
          </span>
          <span className={styles.scopeBadge}>{event.module ?? "General"}</span>
        </>
      )}
    </Link>
  );
}

export default function CalendarView({ initialMonth, events }: Props) {
  const [year, monthNumber] = initialMonth.split("-").map(Number);
  const month = monthNumber - 1;
  const todayKey = formatDateInput(new Date());
  const firstDay = new Date(Date.UTC(year, month, 1));
  const daysInMonth = new Date(Date.UTC(year, month + 1, 0)).getUTCDate();
  const offset = firstDay.getUTCDay();
  const trailing = (7 - ((offset + daysInMonth) % 7)) % 7;
  const monthLabel = new Intl.DateTimeFormat("en-IN", {
    month: "long",
    year: "numeric",
    timeZone: "UTC",
  }).format(firstDay);
  const byDate = new Map<
    string,
    Array<{ event: CalendarEventView; occurrence: CalendarOccurrenceView }>
  >();
  for (const event of events) {
    for (const occurrence of event.occurrences) {
      for (const key of occurrenceDateKeys(occurrence, event.allDay)) {
        const values = byDate.get(key) ?? [];
        values.push({ event, occurrence });
        byDate.set(key, values);
      }
    }
  }
  const monthEvents = events
    .flatMap((event) =>
      event.occurrences.map((occurrence) => ({ event, occurrence })),
    )
    .sort((a, b) => b.occurrence.startAt.localeCompare(a.occurrence.startAt));

  return (
    <div className={styles.layout}>
      <section className={styles.calendar} aria-label="Month calendar">
        <header className={styles.monthHeader}>
          <h2>{monthLabel}</h2>
          <div className={styles.monthNav}>
            <Link
              href={`/internal/calendar?month=${monthKey(year, month - 1)}`}
              aria-label="Previous month"
            >
              ←
            </Link>
            <Link
              href={`/internal/calendar?month=${monthKey(year, month + 1)}`}
              aria-label="Next month"
            >
              →
            </Link>
          </div>
        </header>
        <div className={styles.weekdays} aria-hidden="true">
          {["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"].map((day) => (
            <span key={day}>{day}</span>
          ))}
        </div>
        <div className={styles.grid}>
          {Array.from({ length: offset }, (_, index) => (
            <div key={`empty-${index}`} className={styles.emptyDay} />
          ))}
          {Array.from({ length: daysInMonth }, (_, index) => {
            const day = index + 1;
            const key = `${year}-${String(month + 1).padStart(2, "0")}-${String(day).padStart(2, "0")}`;
            const isToday = key === todayKey;
            return (
              <div
                key={key}
                className={`${styles.day} ${isToday ? styles.currentDay : ""}`}
              >
                <time
                  dateTime={key}
                  aria-current={isToday ? "date" : undefined}
                >
                  {day}
                </time>
                <div className={styles.dayEvents}>
                  {(byDate.get(key) ?? []).map(({ event, occurrence }) => (
                    <EventLink
                      key={`${event._id}-${occurrence.index}`}
                      event={event}
                      occurrence={occurrence}
                      compact
                    />
                  ))}
                </div>
              </div>
            );
          })}
          {Array.from({ length: trailing }, (_, index) => (
            <div key={`trailing-${index}`} className={styles.emptyDay} />
          ))}
        </div>
      </section>
      <aside className={styles.monthEvents}>
        <h2>This month</h2>
        {monthEvents.length === 0 ? (
          <p>No events this month.</p>
        ) : (
          monthEvents.map(({ event, occurrence }) => (
            <EventLink
              key={`${event._id}-${occurrence.index}`}
              event={event}
              occurrence={occurrence}
            />
          ))
        )}
      </aside>
    </div>
  );
}
