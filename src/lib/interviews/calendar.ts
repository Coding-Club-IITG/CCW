import { z } from "zod";
import {
  INTERVIEW_BRANCHES,
  INTERVIEW_DECISIONS,
  PROJECT_MODULES,
} from "@/lib/constants";
import { formatDateInput } from "@/lib/shared/dates";
import type { OrganizerView, Period, Slot } from "./types";

export const shareToken = z.string().regex(/^[a-f0-9]{48}$/);
export const createSchema = z.object({
  title: z.string().trim().min(1).max(160),
  scope: z.enum(PROJECT_MODULES),
});
const instant = z.iso
  .datetime()
  .transform((value) => new Date(value).toISOString());
const period = z.object({ start: instant, end: instant });
const bookedSlot = { id: z.uuid(), bookingId: z.uuid() };
export const maxSlots = 2000;
export const editSchema = z.discriminatedUnion("kind", [
  z.object({
    kind: z.literal("schedule"),
    add: z.array(period).max(maxSlots),
    move: z.array(period.extend({ id: z.uuid() })).max(maxSlots),
    remove: z.array(z.uuid()).max(maxSlots),
  }),
  z.object({
    kind: z.literal("settings"),
    note: z.string().max(32000),
    freeze: instant.nullable(),
  }),
  z.object({ kind: z.literal("publish") }),
  z.object({ kind: z.literal("archive") }),
  z.object({ kind: z.literal("cancelBooking"), ...bookedSlot }),
  z.object({
    kind: z.literal("evaluate"),
    ...bookedSlot,
    score: z.number().min(0).max(10).nullable(),
    decision: z.enum(INTERVIEW_DECISIONS),
  }),
]);
export const updateSchema = z.object({
  revision: z.number().int().nonnegative(),
  edit: editSchema,
});
export type Edit = z.infer<typeof editSchema>;
export const claimSchema = period.extend({
  id: z.uuid(),
  name: z
    .string()
    .trim()
    .max(160)
    .regex(
      /^\p{L}[\p{L}\p{M}]*(?: +\p{L}[\p{L}\p{M}]*)*$/u,
      "Use letters and spaces for the roster name.",
    ),
  phone: z
    .string()
    .trim()
    .regex(/^\+?[\d ()-]{7,24}$/)
    .refine(
      (s) => /^\d{7,15}$/.test(s.replace(/\D/g, "")),
      "Enter a valid phone number.",
    ),
  branch: z.enum(
    Object.keys(INTERVIEW_BRANCHES) as (keyof typeof INTERVIEW_BRANCHES)[],
  ),
});
export type Claim = z.infer<typeof claimSchema>;

export function canCancelBooking(
  state: OrganizerView["state"],
  slot: OrganizerView["slots"][number],
  now: number,
) {
  return (
    state === "published" &&
    Date.parse(slot.start) > now &&
    slot.booking?.decision === "Pending" &&
    slot.booking.score === null
  );
}

export function windowPeriods(
  start: Date,
  end: Date,
  minutes: number,
  gap: number,
): Period[] {
  if (
    !Number.isInteger(minutes) ||
    minutes <= 0 ||
    !Number.isInteger(gap) ||
    gap < 0 ||
    formatDateInput(start) !== formatDateInput(end)
  )
    return [];
  const periods: Period[] = [];
  for (
    let t = +start;
    t + minutes * 60000 <= +end;
    t += (minutes + gap) * 60000
  ) {
    periods.push({
      start: new Date(t).toISOString(),
      end: new Date(t + minutes * 60000).toISOString(),
    });
  }
  return periods;
}

export function scheduleIssue(
  slots: Period[],
  freeze: string | null,
  published: boolean,
) {
  if (slots.length > maxSlots) return "This calendar has too many slots.";
  const sorted = [...slots].sort((a, b) => a.start.localeCompare(b.start));
  if (published && (!slots.length || !freeze))
    return "Add a slot and set the freeze deadline before publishing.";
  if (published && freeze && sorted[0].start <= freeze)
    return "The deadline must be before every interview.";
  for (const [i, slot] of sorted.entries()) {
    if (
      slot.end <= slot.start ||
      formatDateInput(slot.start) !== formatDateInput(slot.end)
    )
      return "Each interview must start and finish on the same day in IST, with a positive duration.";
    if (i && sorted[i - 1].end > slot.start) return "Two interviews overlap.";
  }
  return null;
}

export function shiftSlots(slots: Slot[], minutes: number): Slot[] {
  return slots.map(({ id, start, end }) => ({
    id,
    start: new Date(Date.parse(start) + minutes * 60000).toISOString(),
    end: new Date(Date.parse(end) + minutes * 60000).toISOString(),
  }));
}
