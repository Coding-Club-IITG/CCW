"use client";

import { useId, useState } from "react";
import { CAMPUS_INTERVIEWS_PATH, INTERVIEW_BRANCHES } from "@/lib/constants";
import type { ParticipantView, Slot } from "@/lib/interviews/types";
import {
  formatDateInput,
  formatDate,
  formatDateTime,
  formatTime,
} from "@/lib/shared/dates";
import MarkdownRenderer from "@/components/blog/MarkdownRenderer";
import Button from "@/components/shared/Button";
import InlineNotice from "@/components/shared/InlineNotice";
import Modal from "@/components/shared/Modal";
import BookingHelp from "./BookingHelp";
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
  const formId = useId();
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
      <header className={`${styles.heading} ${styles.candidateHeading}`}>
        <div>
          <p className={styles.meta}>{view.title}</p>
          <h1>{view.scope} Interviews</h1>
        </div>
        {!frozen && <BookingHelp initiallyOpen={!own} />}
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
                  data-status={s.status}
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
      {!frozen && selected && (
        <Modal
          title={own ? "Switch interview" : "Book interview"}
          description={slotLabel(selected) + " IST"}
          onClose={() => setSelected(null)}
          closeDisabled={busy}
          maxWidth={520}
          footer={
            <>
              <Button
                variant="ghost"
                onClick={() => setSelected(null)}
                disabled={busy}
              >
                Cancel
              </Button>
              <Button
                variant="primary"
                type="submit"
                form={formId}
                disabled={!valid || busy}
              >
                {own ? "Confirm switch" : "Confirm booking"}
              </Button>
            </>
          }
        >
          <form
            id={formId}
            className={`${styles.formStack} ${styles.bookingForm}`}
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
            <p className={styles.accountEmail}>{email}</p>
            <label>
              Full name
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
          </form>
        </Modal>
      )}
      {notice && (!selected || frozen) && <InlineNotice>{notice}</InlineNotice>}
    </>
  );
}
