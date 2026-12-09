"use client";

import { CalendarDays } from "lucide-react";
import { useId } from "react";
import {
  formatDateInput,
  formatNumericDate,
  parseDayFirstDateTime,
} from "@/lib/shared/dates";
import styles from "./Interviews.module.scss";

export default function ScheduleDateField({
  label,
  value,
  onChange,
  required = true,
}: {
  label: string;
  value: string;
  onChange: (value: string) => void;
  required?: boolean;
}) {
  const id = useId();
  const parsed = parseDayFirstDateTime(value, "00:00");
  return (
    <div className={styles.field}>
      <label htmlFor={id}>{label}</label>
      <div className={styles.dateField}>
        <input
          id={id}
          type="text"
          value={value}
          placeholder="DD/MM/YYYY"
          maxLength={10}
          required={required}
          pattern="[0-9]{2}/[0-9]{2}/[0-9]{4}"
          title="DD/MM/YYYY"
          onChange={(e) => onChange(e.target.value)}
        />
        <span className={styles.picker}>
          <CalendarDays size={16} aria-hidden="true" />
          <input
            type="date"
            aria-label={"Choose " + label.toLowerCase()}
            value={parsed ? formatDateInput(parsed) : ""}
            onChange={(e) =>
              onChange(e.target.value ? formatNumericDate(e.target.value) : "")
            }
          />
        </span>
      </div>
    </div>
  );
}
