"use client";

import { useState } from "react";
import { CAMPUS_INTERVIEWS_PATH, INTERVIEW_BRANCHES } from "@/lib/constants";
import {
  formatDateInput,
  formatDate,
  formatDateTime,
  formatTime,
} from "@/lib/shared/dates";
import type { ParticipantView, Slot } from "@/lib/interviews/types";
import Button from "@/components/shared/Button";
import Modal from "@/components/shared/Modal";
import InlineNotice from "@/components/shared/InlineNotice";
import MarkdownRenderer from "@/components/blog/MarkdownRenderer";
import DayCalendar from "./DayCalendar";
import { message, remaining, send, useCalendar, useNow } from "./useCalendar";
import styles from "./Interviews.module.scss";

const slotLabel = (slot: Slot) =>
  formatDate(slot.start) +
  ", " +
  formatTime(slot.start) +
  " - " +
  formatTime(slot.end);
export default function CandidateCalendar({
  initial,
  token,
  name,
  email,
  asOf,
}: {
  initial: ParticipantView;
  token: string;
  name: string;
  email: string;
  asOf: number;
}) {
  const url = CAMPUS_INTERVIEWS_PATH + "/" + token + "/booking";
  const { view, accept, refresh, notice, setNotice } = useCalendar(
    initial,
    url,
    300000,
  );
  const now = useNow(asOf);
  const [selected, setSelected] = useState<Slot | null>(null);
  const [busy, setBusy] = useState(false);
  const frozen =
    !!view.freeze && now !== null && now >= Date.parse(view.freeze);
  const own = view.slots.find((s) => s.status === "Your interview");
  const current = view.slots.find((s) => s.id === selected?.id);
  const valid =
    selected &&
    current?.status === "Open" &&
    current.start === selected.start &&
    current.end === selected.end;
  return (
    <>
      <header className={styles.heading}>
        <div>
          <p className={styles.meta}>{view.title}</p>
          <h1>{view.scope} Interviews</h1>
        </div>
      </header>
      {view.note && (
        <section className={styles.panel}>
          <MarkdownRenderer className={styles.note} content={view.note} />
        </section>
      )}
      <div className={styles.candidateWorkspace}>
        {(own || view.freeze) && (
          <aside className={styles.sidebar} aria-label="Booking details">
            {own && (
              <section className={styles.confirmation}>
                <h2>Your interview</h2>
                <p>{slotLabel(own)}</p>
                <strong>
                  {now !== null && now >= Date.parse(own.start)
                    ? "Your scheduled start time has arrived."
                    : remaining(own.start, now) + " until your interview"}
                </strong>
              </section>
            )}
            {view.freeze && (
              <div className={styles.deadline}>
                <span className={styles.meta}>
                  {frozen ? "Booking closed" : "Booking closes"}
                </span>
                <strong>{formatDateTime(view.freeze)}</strong>
                {!frozen && (
                  <small>{remaining(view.freeze, now)} remaining</small>
                )}
              </div>
            )}
          </aside>
        )}
        <div className={styles.agenda}>
          <DayCalendar
            slots={view.slots}
            preferredDay={own ? formatDateInput(own.start) : undefined}
          >
            {(rows) =>
              rows.map((s, i) => (
                <div
                  key={s.id}
                  className={styles.slot}
                  data-highlight={s.status === "Your interview" || undefined}
                  style={{
                    marginTop:
                      i && s.start > rows[i - 1].end ? ".8rem" : undefined,
                  }}
                >
                  <span className={styles.time}>
                    {formatTime(s.start)} - {formatTime(s.end)}
                  </span>
                  <strong>{s.status}</strong>
                  {!frozen && s.status === "Open" && (
                    <Button
                      onClick={() => {
                        setSelected(s);
                        setNotice("");
                      }}
                    >
                      {selected?.id === s.id ? "Selected" : "Select time"}
                    </Button>
                  )}
                </div>
              ))
            }
          </DayCalendar>
        </div>
      </div>
      <div>
        {!frozen && selected && (
          <Modal
            title={own ? "Switch interview" : "Book interview"}
            description={slotLabel(selected) + " IST"}
            onClose={() => setSelected(null)}
            closeDisabled={busy}
            maxWidth={500}
          >
            <form
              onSubmit={async (e) => {
                e.preventDefault();
                if (!valid || busy) return;
                const data = new FormData(e.currentTarget);
                setBusy(true);
                setNotice("");
                try {
                  accept(
                    await send<ParticipantView>(url, {
                      id: selected.id,
                      start: selected.start,
                      end: selected.end,
                      name: data.get("name"),
                      phone: data.get("phone"),
                      branch: data.get("branch"),
                    }),
                  );
                  setSelected(null);
                  setNotice("Your booking is confirmed.");
                } catch (error) {
                  setNotice(message(error));
                  await refresh();
                } finally {
                  setBusy(false);
                }
              }}
            >
              {notice && <InlineNotice tone="error">{notice}</InlineNotice>}
              {!valid && (
                <InlineNotice tone="warning">
                  {current?.status === "Open"
                    ? "The updated time is " + slotLabel(current) + ". "
                    : "This slot is unavailable. "}
                  Select an open time to confirm.
                </InlineNotice>
              )}
              <p>{email}</p>
              <div className={styles.formStack}>
                <label>
                  Roster name
                  <input
                    name="name"
                    autoComplete="name"
                    required
                    maxLength={160}
                    defaultValue={view.contact?.name ?? name}
                  />
                </label>
                <label>
                  Phone number
                  <input
                    name="phone"
                    type="tel"
                    autoComplete="tel"
                    required
                    defaultValue={view.contact?.phone}
                  />
                </label>
                <label>
                  Undergraduate programme
                  <select
                    name="branch"
                    required
                    defaultValue={view.contact?.branch ?? ""}
                  >
                    <option value="">Select a programme</option>
                    {Object.entries(INTERVIEW_BRANCHES).map(([code, label]) => (
                      <option key={code} value={code}>
                        {label}
                      </option>
                    ))}
                  </select>
                </label>
              </div>
              <Button variant="primary" type="submit" disabled={!valid || busy}>
                {own ? "Confirm switch" : "Confirm booking"}
              </Button>
            </form>
          </Modal>
        )}
      </div>
      {notice && (!selected || frozen) && <InlineNotice>{notice}</InlineNotice>}
    </>
  );
}
