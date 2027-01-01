"use client";

import { useMemo, useState } from "react";
import { ArrowUpRight, Copy, Download, UserRoundMinus } from "lucide-react";
import Link from "next/link";
import { CAMPUS_INTERVIEWS_PATH } from "@/lib/constants";
import {
  canCancelBooking,
  scheduleIssue,
  type Edit,
} from "@/lib/interviews/calendar";
import type { OrganizerView, Slot } from "@/lib/interviews/types";
import {
  formatDateInput,
  formatDateTime,
  formatTime,
} from "@/lib/shared/dates";
import MarkdownRenderer from "@/components/blog/MarkdownRenderer";
import BackLink from "@/components/shared/BackLink";
import Button from "@/components/shared/Button";
import InlineNotice from "@/components/shared/InlineNotice";
import { useConfirm } from "@/components/shared/useConfirm";
import {
  Settings,
  AddSlots,
  Evaluate,
  MoveForm,
  type Save,
} from "./OrganizerForms";
import OrganizerTimeGrid, {
  type GridSlot,
  type SlotSelection,
} from "./OrganizerTimeGrid";
import DayCalendar from "./DayCalendar";
import { message, remaining, send, useCalendar, useNow } from "./useCalendar";
import styles from "./Interviews.module.scss";

type Schedule = Extract<Edit, { kind: "schedule" }>;
export default function OrganizerCalendar({
  initial,
  asOf,
}: {
  initial: OrganizerView;
  asOf: number;
}) {
  const url = "/api/admin/interviews/" + initial.id;
  const { view, accept, refresh, notice, setNotice } = useCalendar(
    initial,
    url,
    30000,
  );
  const { confirm, confirmDialog } = useConfirm();
  const now = useNow(asOf);
  const [saving, setSaving] = useState(false);
  const [selection, setSelection] = useState<SlotSelection | null>(null);
  const [preview, setPreview] = useState<{
    edit: Schedule;
    revision: number;
  } | null>(null);
  const editable = view.state !== "archived";
  const selected = selection?.slots ?? [];
  const save: Save = async (edit, revision) => {
    if (saving) return false;
    setSaving(true);
    setNotice("");
    try {
      accept(await send<OrganizerView>(url, { revision, edit }));
      setNotice("Changes saved.");
      return true;
    } catch (error) {
      setNotice(message(error));
      await refresh();
      return false;
    } finally {
      setSaving(false);
    }
  };
  function stage(change: Partial<Omit<Schedule, "kind">>, revision: number) {
    setPreview({
      revision,
      edit: { kind: "schedule", move: [], add: [], remove: [], ...change },
    });
  }
  function select(slot: Slot) {
    const slots = selected.some((s) => s.id === slot.id)
      ? selected.filter((s) => s.id !== slot.id)
      : [...selected, slot].sort((a, b) => a.start.localeCompare(b.start));
    setSelection(
      slots.length
        ? { slots, revision: selection?.revision ?? view.revision }
        : null,
    );
    setPreview(null);
  }
  const stagedSlots = preview
    ? [
        ...view.slots
          .filter((s) => !preview.edit.remove.includes(s.id))
          .map((s) => preview.edit.move.find((m) => m.id === s.id) ?? s),
        ...preview.edit.add,
      ]
    : [];
  const issue =
    preview &&
    (preview.revision !== view.revision
      ? "The calendar changed. Clear the selection and preview again."
      : scheduleIssue(stagedSlots, view.freeze, view.state === "published"));
  const rows = useMemo<GridSlot[]>(() => {
    if (!preview) return view.slots;
    const previews = [...preview.edit.add, ...preview.edit.move]
      .filter(
        (slot) =>
          slot.end > slot.start &&
          formatDateInput(slot.start) === formatDateInput(slot.end),
      )
      .map((slot, i) => ({
        ...slot,
        id: "preview-" + i,
        booking: null,
        preview: true,
      }));
    return [...view.slots, ...previews];
  }, [view.slots, preview]);
  const single =
    selected.length === 1
      ? view.slots.find((s) => s.id === selected[0].id)
      : null;
  async function removeBooking() {
    if (!single?.booking) return;
    const { id, booking, start, end } = single;
    const consequence =
      view.freeze && now !== null && now < Date.parse(view.freeze)
        ? "The slot will reopen for another candidate."
        : "The slot will stay on the schedule. Booking has closed.";
    const confirmed = await confirm({
      title: "Remove booking?",
      description: `Remove ${booking.name} from ${view.title} on ${formatDateTime(start)} – ${formatTime(end)} IST? ${consequence}`,
      confirmLabel: "Remove booking",
      variant: "danger",
    });
    if (!confirmed) return;
    if (
      await save(
        { kind: "cancelBooking", id, bookingId: booking.bookingId },
        view.revision,
      )
    ) {
      setSelection(null);
      setPreview(null);
      setNotice("Booking removed. The time slot is still on the schedule.");
    }
  }
  const schedulePreview = editable && preview && (
    <section className={styles.schedulePreview} aria-label="Schedule preview">
      <h3>Schedule preview</h3>
      {preview.edit.remove.length > 0 && (
        <p>
          Remove {preview.edit.remove.length} open{" "}
          {preview.edit.remove.length === 1 ? "interview" : "interviews"}.
        </p>
      )}
      {preview.edit.remove.length === 0 && (
        <ul className={styles.preview}>
          {[...preview.edit.add, ...preview.edit.move].map((s, i) => (
            <li key={i}>
              {formatDateTime(s.start)} - {formatTime(s.end)}
            </li>
          ))}
        </ul>
      )}
      {issue && <InlineNotice tone="error">{issue}</InlineNotice>}
      <div className={styles.actions}>
        <Button
          variant="primary"
          disabled={saving || !!issue}
          onClick={async () => {
            if (await save(preview.edit, preview.revision)) {
              setSelection(null);
              setPreview(null);
            }
          }}
        >
          Save schedule
        </Button>
        <Button onClick={() => setPreview(null)}>Cancel preview</Button>
      </div>
    </section>
  );
  return (
    <>
      <BackLink href="/admin/interviews" label="Interview Scheduler" />
      <header className={styles.heading}>
        <div>
          <div className={styles.meta}>
            {view.scope}
            {view.coordinatorVisible && " · Shared with Senior Coordinators"}
            <span className={styles.state} data-state={view.state}>
              {view.state}
            </span>
          </div>
          <h1>{view.title}</h1>
        </div>
        <div className={styles.actions}>
          {view.state === "published" && (
            <>
              <Button
                variant="primary"
                onClick={async () => {
                  try {
                    await navigator.clipboard.writeText(
                      location.origin +
                        CAMPUS_INTERVIEWS_PATH +
                        "/" +
                        view.token,
                    );
                    setNotice("Candidate link copied.");
                  } catch {
                    setNotice("Copy the address from the candidate link.");
                  }
                }}
              >
                <Copy size={15} /> Copy link
              </Button>
              <Link
                prefetch={false}
                className={styles.button}
                href={CAMPUS_INTERVIEWS_PATH + "/" + view.token}
              >
                Candidate link <ArrowUpRight size={15} />
              </Link>
            </>
          )}
          {view.state === "draft" && (
            <Button
              variant="primary"
              disabled={saving}
              onClick={() => save({ kind: "publish" }, view.revision)}
            >
              Publish link
            </Button>
          )}
          <a
            className={styles.button}
            href={"/api/admin/interviews/" + view.id + "/roster"}
          >
            <Download size={15} /> Roster CSV
          </a>
        </div>
      </header>
      {confirmDialog}
      {notice && <InlineNotice>{notice}</InlineNotice>}
      {view.note && (
        <section className={styles.panel}>
          <MarkdownRenderer className={styles.note} content={view.note} />
        </section>
      )}
      <div className={styles.workspace}>
        <div className={styles.agenda}>
          <DayCalendar slots={rows}>
            {(day) => (
              <OrganizerTimeGrid
                rows={day}
                now={now}
                selection={selection}
                editable={editable}
                select={select}
                beginMove={(slot) => {
                  const group = selection?.slots.some((v) => v.id === slot.id)
                    ? selection
                    : { slots: [slot], revision: view.revision };
                  setSelection(group);
                  setPreview(null);
                  return group;
                }}
                previewMove={(move, revision) => {
                  if (move.length) stage({ move }, revision);
                  else setPreview(null);
                }}
              />
            )}
          </DayCalendar>
        </div>
        <aside className={styles.sidebar} aria-label="Schedule tools">
          {selection && (
            <section
              className={styles.selection}
              aria-label="Selected interviews"
            >
              <header className={styles.selectionHeader}>
                <div>
                  <h2>
                    {single
                      ? (single.booking?.name ?? "Open interview")
                      : selected.length + " selected"}
                  </h2>
                  {single && (
                    <p>
                      {formatDateTime(single.start)} - {formatTime(single.end)}
                    </p>
                  )}
                </div>
                <Button
                  variant="ghost"
                  size="small"
                  onClick={() => {
                    setSelection(null);
                    setPreview(null);
                  }}
                >
                  Clear selection
                </Button>
              </header>
              {single?.booking && (
                <Evaluate
                  key={single.booking.bookingId}
                  slot={single}
                  view={view}
                  save={save}
                  busy={saving}
                />
              )}
              {single &&
                now !== null &&
                canCancelBooking(view.state, single, now) && (
                  <div>
                    <Button
                      variant="danger"
                      disabled={saving}
                      onClick={removeBooking}
                    >
                      <UserRoundMinus size={16} aria-hidden="true" />
                      Remove booking
                    </Button>
                  </div>
                )}
              {editable && (
                <MoveForm
                  key={selected.map((s) => s.id).join(",")}
                  slots={selected}
                  preview={(move) => stage({ move }, selection.revision)}
                >
                  <Button
                    onClick={() =>
                      stage(
                        { remove: selected.map((s) => s.id) },
                        selection.revision,
                      )
                    }
                    disabled={selected.some(
                      (s) => view.slots.find((v) => v.id === s.id)?.booking,
                    )}
                  >
                    Preview removal
                  </Button>
                </MoveForm>
              )}
              {preview?.edit.add.length === 0 && schedulePreview}
            </section>
          )}
          <div className={styles.sectionHead}>
            <h2>Link settings</h2>
          </div>
          <div className={styles.deadline}>
            <span className={styles.meta}>Booking deadline</span>
            <strong>
              {view.freeze ? formatDateTime(view.freeze) : "Not set"}
            </strong>
            {view.freeze && (
              <small>
                {now !== null && now >= Date.parse(view.freeze)
                  ? "Booking closed"
                  : remaining(view.freeze, now) + " remaining"}
              </small>
            )}
          </div>
          {editable && (
            <AddSlots preview={(add) => stage({ add }, view.revision)}>
              {!!preview?.edit.add.length && schedulePreview}
            </AddSlots>
          )}
          {editable && <Settings view={view} save={save} busy={saving} />}
          {view.state === "published" && (
            <div className={styles.archiveAction}>
              <Button
                disabled={saving}
                onClick={async () => {
                  if (
                    await confirm({
                      title: "Archive link?",
                      description:
                        "Candidates will lose access to this link. The roster and evaluations will remain available to organizers.",
                      confirmLabel: "Archive link",
                      variant: "danger",
                    })
                  )
                    void save({ kind: "archive" }, view.revision);
                }}
              >
                Archive link
              </Button>
            </div>
          )}
        </aside>
      </div>
    </>
  );
}
