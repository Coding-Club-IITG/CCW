"use client";

import { useEffect, useRef } from "react";
import { Check, GripVertical } from "lucide-react";
import { shiftSlots } from "@/lib/interviews/calendar";
import type { OrganizerView, Slot } from "@/lib/interviews/types";
import { formatDateInput, formatTime } from "@/lib/shared/dates";
import Button from "@/components/shared/Button";
import CurrentTimeMarker from "@/components/shared/CurrentTimeMarker";
import styles from "./Interviews.module.scss";

export type GridSlot = OrganizerView["slots"][number] & { preview?: boolean };
export type SlotSelection = { slots: Slot[]; revision: number };

export default function OrganizerTimeGrid({
  rows,
  now,
  selection,
  editable,
  select,
  beginMove,
  previewMove,
}: {
  rows: GridSlot[];
  now: number | null;
  selection: SlotSelection | null;
  editable: boolean;
  select: (slot: Slot) => void;
  beginMove: (slot: Slot) => SlotSelection;
  previewMove: (move: Slot[], revision: number) => void;
}) {
  const scroller = useRef<HTMLDivElement>(null);
  const drag = useRef<{
    y: number;
    scroll: number;
    group: SlotSelection;
    scale: number;
  } | null>(null);
  const day = formatDateInput(rows[0].start);
  const today =
    now !== null && formatDateInput(new Date(now)) === day ? now : null;
  const starts = rows.map((s) => Date.parse(s.start)),
    ends = rows.map((s) => Date.parse(s.end));
  const shortest = Math.min(...ends.map((end, i) => (end - starts[i]) / 60000));
  const scale = Math.max(3, 28 / Math.max(1, shortest)); // pixels per minute, with room to select short interviews
  const tickInterval = (scale > 10 ? 5 : scale > 5 ? 15 : 30) * 60000;
  const first =
    Math.floor(Math.min(...starts, today ?? Infinity) / tickInterval) *
    tickInterval;
  const last =
    Math.ceil(Math.max(...ends, today ?? -Infinity) / tickInterval) *
    tickInterval;
  const y = (value: number) => ((value - first) / 60000) * scale;
  const ticks = Array.from(
    { length: (last - first) / tickInterval + 1 },
    (_, i) => first + i * tickInterval,
  );
  const firstSlotOffset = ((Math.min(...starts) - first) / 60000) * scale;
  const scrollDay = useRef("");
  useEffect(() => {
    if (scrollDay.current !== day && scroller.current) {
      scroller.current.scrollTop = Math.max(0, firstSlotOffset - 16);
      scrollDay.current = day;
    }
  }, [day, firstSlotOffset]);

  return (
    <div
      ref={scroller}
      className={styles.gridScroll}
      role="region"
      aria-label="Daily timeline"
      tabIndex={0}
    >
      <div className={styles.timeGrid} style={{ height: y(last) }}>
        {ticks.map((t) => (
          <div key={t} className={styles.tick} style={{ top: y(t) }}>
            <time>{formatTime(new Date(t))}</time>
          </div>
        ))}
        {rows.map((s, i) => {
          const selected = !!selection?.slots.some((v) => v.id === s.id);
          const time = formatTime(s.start) + " - " + formatTime(s.end);
          const name = s.booking?.name ?? "Open";
          return (
            <div
              key={s.id}
              className={styles.gridSlot}
              data-booked={!!s.booking || undefined}
              data-selected={selected || undefined}
              data-preview={s.preview || undefined}
              style={{
                top: y(starts[i]),
                height: ((ends[i] - starts[i]) / 60000) * scale,
              }}
            >
              {s.preview ? (
                <span className={styles.ghost}>Preview · {time}</span>
              ) : (
                <>
                  <button
                    type="button"
                    className={styles.gridSelect}
                    aria-label={name + ", " + time}
                    aria-pressed={selected}
                    onClick={() => select(s)}
                  >
                    <span className={styles.check} aria-hidden="true">
                      {selected && <Check size={12} />}
                    </span>
                    <strong>{name}</strong>
                    <span className={styles.gridTime}>{time}</span>
                  </button>
                  {editable && (
                    <Button
                      iconOnly
                      variant="ghost"
                      size="small"
                      className={styles.drag}
                      aria-label={"Drag interview at " + formatTime(s.start)}
                      title="Drag to move in five-minute steps"
                      onPointerDown={(e) => {
                        drag.current = {
                          y: e.clientY,
                          scroll: scroller.current?.scrollTop ?? 0,
                          scale,
                          group: beginMove(s),
                        };
                        e.currentTarget.setPointerCapture(e.pointerId);
                      }}
                      onPointerMove={(e) => {
                        const active = drag.current;
                        if (!active) return;
                        const dy =
                          e.clientY -
                          active.y +
                          (scroller.current?.scrollTop ?? 0) -
                          active.scroll;
                        const minutes = Math.round(dy / (5 * active.scale)) * 5;
                        previewMove(
                          minutes
                            ? shiftSlots(active.group.slots, minutes)
                            : [],
                          active.group.revision,
                        );
                      }}
                      onPointerCancel={() => {
                        if (drag.current)
                          previewMove([], drag.current.group.revision);
                        drag.current = null;
                      }}
                      onPointerUp={() => {
                        drag.current = null;
                      }}
                    >
                      <GripVertical size={16} />
                    </Button>
                  )}
                </>
              )}
            </div>
          );
        })}
        {today !== null && <CurrentTimeMarker top={y(today)} />}
      </div>
    </div>
  );
}
