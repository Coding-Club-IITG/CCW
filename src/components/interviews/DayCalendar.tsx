"use client";

import { useMemo, useState, type ReactNode } from "react";
import type { Slot } from "@/lib/interviews/types";
import { formatDateInput, formatNumericDate } from "@/lib/shared/dates";
import EmptyState from "@/components/shared/EmptyState";
import FilterChips from "@/components/shared/FilterChips";
import styles from "./Interviews.module.scss";

export default function DayCalendar<T extends Slot>({
  slots,
  children,
  preferredDay,
}: {
  slots: T[];
  preferredDay?: string;
  children: (rows: T[]) => ReactNode;
}) {
  const [selected, setSelected] = useState("");
  const dates = useMemo(() => {
    const groups = new Map<string, T[]>();
    for (const slot of slots) {
      const key = formatDateInput(slot.start);
      const group = groups.get(key);
      if (group) group.push(slot);
      else groups.set(key, [slot]);
    }
    for (const group of groups.values())
      group.sort((a, b) => a.start.localeCompare(b.start));
    return groups;
  }, [slots]);
  const days = [...dates.keys()].sort();
  const day = dates.has(selected)
    ? selected
    : preferredDay && dates.has(preferredDay)
      ? preferredDay
      : days[0];
  return (
    <section className={styles.calendar} aria-label="Interview calendar">
      <header className={styles.sectionHead}>
        <h2>Schedule</h2>
        <span>All times in IST</span>
      </header>
      {day ? (
        <>
          <div className={styles.days}>
            <FilterChips
              label="Interview dates"
              options={days.map((d) => ({
                label: formatNumericDate(d),
                active: day === d,
                onClick: () => setSelected(d),
              }))}
            />
          </div>
          {children(dates.get(day)!)}
        </>
      ) : (
        <EmptyState title="No interview times yet" />
      )}
    </section>
  );
}
