"use client";
import { useState, type ReactNode } from "react";
import { INTERVIEW_DECISIONS } from "@/lib/constants";
import {
  shiftSlots,
  windowPeriods,
  type Edit,
} from "@/lib/interviews/calendar";
import type {
  Evaluation,
  OrganizerView,
  Period,
  Slot,
} from "@/lib/interviews/types";
import {
  formatTimeInput,
  formatNumericDate,
  parseDayFirstDateTime,
} from "@/lib/shared/dates";
import Button from "@/components/shared/Button";
import InlineNotice from "@/components/shared/InlineNotice";
import SegmentedControl from "@/components/shared/SegmentedControl";
import MarkdownEditor from "@/components/shared/MarkdownEditor";
import ScheduleDateField from "./ScheduleDateField";
import styles from "./Interviews.module.scss";
export type Save = (edit: Edit, revision: number) => Promise<boolean>;

export function Settings({
  view,
  save,
  busy,
}: {
  view: OrganizerView;
  save: Save;
  busy: boolean;
}) {
  const [draft, setDraft] = useState<{
    note: string;
    date: string;
    time: string;
    revision: number;
  } | null>(null);
  const [error, setError] = useState("");
  const settings = draft ?? {
    note: view.note,
    date: view.freeze ? formatNumericDate(view.freeze) : "",
    time: view.freeze ? formatTimeInput(view.freeze) : "",
    revision: view.revision,
  };
  return (
    <details className={styles.tool}>
      <summary>Edit note and deadline</summary>
      <form
        onSubmit={async (e) => {
          e.preventDefault();
          const freeze = parseDayFirstDateTime(settings.date, settings.time);
          if ((settings.date || settings.time) && !freeze) {
            setError(
              "Enter a valid booking deadline using DD/MM/YYYY and a time.",
            );
            return;
          }
          setError("");
          if (
            await save(
              {
                kind: "settings",
                note: settings.note,
                freeze: freeze?.toISOString() ?? null,
              },
              settings.revision,
            )
          )
            setDraft(null);
        }}
      >
        <div className={styles.fields}>
          <ScheduleDateField
            label="Deadline date"
            required={view.state === "published" || !!settings.time}
            value={settings.date}
            onChange={(date) => setDraft({ ...settings, date })}
          />
          <label>
            Deadline time
            <input
              type="time"
              required={view.state === "published" || !!settings.date}
              value={settings.time}
              onChange={(e) => setDraft({ ...settings, time: e.target.value })}
            />
          </label>
        </div>
        {error && <InlineNotice tone="error">{error}</InlineNotice>}
        <label htmlFor="interview-note">Participant note</label>
        <MarkdownEditor
          id="interview-note"
          value={settings.note}
          onChange={(note) => setDraft({ ...settings, note })}
          rows={6}
        />
        <div className={styles.actions}>
          <Button type="submit" disabled={!draft || busy}>
            Save settings
          </Button>
          {draft && (
            <Button onClick={() => setDraft(null)}>Discard edits</Button>
          )}
        </div>
      </form>
    </details>
  );
}

export function AddSlots({
  preview,
  children,
}: {
  preview: (items: Period[]) => void;
  children: ReactNode;
}) {
  const [date, setDate] = useState("");
  const [mode, setMode] = useState("window");
  const [error, setError] = useState("");
  return (
    <details className={styles.tool}>
      <summary>Add interview times</summary>
      <form
        onSubmit={(e) => {
          e.preventDefault();
          const f = new FormData(e.currentTarget);
          const start = parseDayFirstDateTime(date, String(f.get("start")));
          const end = parseDayFirstDateTime(date, String(f.get("end")));
          if (!start || !end) {
            setError("Enter a valid date using DD/MM/YYYY.");
            return;
          }
          const items =
            end > start
              ? mode === "window"
                ? windowPeriods(
                    start,
                    end,
                    Number(f.get("duration")),
                    Number(f.get("gap")),
                  )
                : [{ start: start.toISOString(), end: end.toISOString() }]
              : [];
          if (!items.length) {
            setError("No interview fits inside this window.");
            return;
          }
          setError("");
          preview(items);
        }}
      >
        <div className={styles.fields}>
          <div className={styles.full}>
            <SegmentedControl
              label="Entry type"
              segments={[
                {
                  label: "Time window",
                  active: mode === "window",
                  onClick: () => setMode("window"),
                },
                {
                  label: "Single slot",
                  active: mode === "slot",
                  onClick: () => setMode("slot"),
                },
              ]}
            />
          </div>
          <div className={styles.full}>
            <ScheduleDateField
              label="Interview date"
              value={date}
              onChange={setDate}
            />
          </div>
          <label>
            Start time
            <input type="time" name="start" required />
          </label>
          <label>
            End time
            <input type="time" name="end" required />
          </label>
          {mode === "window" && (
            <>
              <label>
                Duration (minutes)
                <input
                  type="number"
                  name="duration"
                  defaultValue={20}
                  min={1}
                  required
                />
              </label>
              <label>
                Gap (minutes)
                <input
                  type="number"
                  name="gap"
                  defaultValue={5}
                  min={0}
                  required
                />
              </label>
            </>
          )}
        </div>
        <Button type="submit">Preview slots</Button>
        {error && <InlineNotice tone="error">{error}</InlineNotice>}
      </form>
      {children}
    </details>
  );
}

export function Evaluate({
  slot,
  view,
  save,
  busy,
}: {
  slot: OrganizerView["slots"][number];
  view: OrganizerView;
  save: Save;
  busy: boolean;
}) {
  const b = slot.booking!;
  const [draft, setDraft] = useState<
    (Evaluation & { revision: number }) | null
  >(null);
  const values = draft ?? {
    decision: b.decision,
    score: b.score,
    revision: view.revision,
  };
  return (
    <details className={styles.evaluation}>
      <summary>Candidate details</summary>
      <p>
        {b.email} · {b.phone} · {b.branch}
      </p>
      <form
        onSubmit={async (e) => {
          e.preventDefault();
          if (
            await save(
              {
                kind: "evaluate",
                id: slot.id,
                bookingId: b.bookingId,
                score: values.score,
                decision: values.decision,
              },
              values.revision,
            )
          )
            setDraft(null);
        }}
      >
        <div className={styles.fields}>
          <label>
            Score (0-10)
            <input
              type="number"
              step="any"
              min={0}
              max={10}
              value={values.score ?? ""}
              onChange={(e) =>
                setDraft({
                  ...values,
                  score: e.target.value === "" ? null : Number(e.target.value),
                })
              }
            />
          </label>
          <label>
            Selection status
            <select
              value={values.decision}
              onChange={(e) =>
                setDraft({
                  ...values,
                  decision: e.target.value as Evaluation["decision"],
                })
              }
            >
              {INTERVIEW_DECISIONS.map((d) => (
                <option key={d}>{d}</option>
              ))}
            </select>
          </label>
        </div>
        <Button type="submit" disabled={!draft || busy}>
          Save evaluation
        </Button>{" "}
        {draft && <Button onClick={() => setDraft(null)}>Discard edits</Button>}
      </form>
    </details>
  );
}

export function MoveForm({
  slots,
  preview,
  children,
}: {
  slots: Slot[];
  preview: (move: Slot[]) => void;
  children: ReactNode;
}) {
  const [startDay, setStartDay] = useState(formatNumericDate(slots[0].start));
  const [endDay, setEndDay] = useState(formatNumericDate(slots[0].end));
  const [error, setError] = useState("");
  return (
    <form
      onSubmit={(e) => {
        e.preventDefault();
        const data = new FormData(e.currentTarget);
        const start = parseDayFirstDateTime(
          startDay,
          String(data.get("start")),
        );
        if (!start) {
          setError("Enter a valid start date using DD/MM/YYYY.");
          return;
        }
        const moved = shiftSlots(
          slots,
          (+start - Date.parse(slots[0].start)) / 60000,
        );
        if (slots.length === 1) {
          const end = parseDayFirstDateTime(endDay, String(data.get("end")));
          if (!end) {
            setError("Enter a valid end date using DD/MM/YYYY.");
            return;
          }
          moved[0].end = end.toISOString();
        }
        setError("");
        preview(moved);
      }}
    >
      <div className={styles.fields}>
        <ScheduleDateField
          label={slots.length === 1 ? "Start date" : "First selected date"}
          value={startDay}
          onChange={setStartDay}
        />
        <label>
          Start time
          <input
            type="time"
            name="start"
            defaultValue={formatTimeInput(slots[0].start)}
            required
          />
        </label>
        {slots.length === 1 && (
          <>
            <ScheduleDateField
              label="End date"
              value={endDay}
              onChange={setEndDay}
            />
            <label>
              End time
              <input
                type="time"
                name="end"
                defaultValue={formatTimeInput(slots[0].end)}
                required
              />
            </label>
          </>
        )}
      </div>
      {error && <InlineNotice tone="error">{error}</InlineNotice>}
      <div className={styles.actions}>
        <Button type="submit">Preview move</Button>
        {children}
      </div>
    </form>
  );
}
