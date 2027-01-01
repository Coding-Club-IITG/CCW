import { randomBytes, randomUUID } from "node:crypto";
import mongoose, {
  type HydratedDocument,
  type InferSchemaType,
} from "mongoose";
import type { CampusIdentity } from "@/lib/auth/institute";
import { interviewLinkFilter, type Organizer } from "@/lib/access/interviews";
import { AppResultError, type AppErrorCode } from "@/lib/api/result";
import { auditedTransaction } from "@/lib/audit";
import type { AuditAction, ProjectModuleName } from "@/lib/constants";
import { connectMongoDB } from "@/lib/db/mongodb";
import InterviewLink from "@/models/InterviewLink";
import {
  canCancelBooking,
  scheduleIssue,
  shareToken,
  type Claim,
  type Edit,
} from "./calendar";
import type {
  BookedInterview,
  Booking,
  OrganizerView,
  ParticipantView,
} from "./types";

type Link = HydratedDocument<InferSchemaType<typeof InterviewLink.schema>>;
export function fail(code: AppErrorCode, message: string): never {
  throw new AppResultError({ code, message });
}
export function missing(): never {
  return fail("NOT_FOUND", "Interview calendar not found.");
}

function calendarInfo(link: Link) {
  return {
    title: link.title,
    scope: link.scope,
    note: link.note,
    freeze: link.freeze?.toISOString() ?? null,
  };
}
function contact(b: Booking) {
  return { name: b.name, email: b.email, phone: b.phone, branch: b.branch };
}
function owns(b: Booking | null, who: CampusIdentity) {
  return b?.subject === who.subject && b.tenant === who.tenant;
}
function organizerView(link: Link): OrganizerView {
  return {
    ...calendarInfo(link),
    id: link.id,
    coordinatorVisible: link.coordinatorVisible,
    token: link.token,
    state: link.state,
    revision: link.revision,
    slots: link.slots.map(({ id, start, end, booking }) => ({
      id,
      start,
      end,
      booking: booking && {
        ...contact(booking),
        bookingId: booking.bookingId,
        score: booking.score,
        decision: booking.decision,
      },
    })),
  };
}
export function participantView(
  link: Link,
  who: CampusIdentity,
): ParticipantView {
  const own = link.slots.find((s) => owns(s.booking, who))?.booking;
  return {
    ...calendarInfo(link),
    contact: own ? contact(own) : null,
    slots: link.slots.map(({ id, start, end, booking }) => ({
      id,
      start,
      end,
      status: !booking
        ? "Open"
        : owns(booking, who)
          ? "Your interview"
          : "Booked",
    })),
  };
}

export async function publishedLink(token: string) {
  if (!shareToken.safeParse(token).success) missing();
  await connectMongoDB();
  return (
    (await InterviewLink.findOne({ token, state: "published" })) ?? missing()
  );
}
export async function listMyInterviews(who: CampusIdentity) {
  await connectMongoDB();
  const owner = {
    "booking.tenant": who.tenant,
    "booking.subject": who.subject,
  };
  return InterviewLink.aggregate<BookedInterview>([
    { $match: { state: "published", slots: { $elemMatch: owner } } },
    { $unwind: "$slots" },
    {
      $match: {
        "slots.booking.tenant": who.tenant,
        "slots.booking.subject": who.subject,
      },
    },
    {
      $project: {
        _id: 0,
        title: 1,
        token: 1,
        scope: 1,
        start: "$slots.start",
        end: "$slots.end",
      },
    },
    { $sort: { start: 1, token: 1 } },
  ]).exec();
}

export async function listLinks(organizer: Organizer) {
  await connectMongoDB();
  const links = await InterviewLink.find(interviewLinkFilter(organizer))
    .sort({ _id: -1 })
    .select("title scope state coordinatorVisible")
    .lean();
  return links.map((link) => ({
    id: String(link._id),
    title: link.title,
    scope: link.scope,
    coordinatorVisible: link.coordinatorVisible,
    state: link.state,
  }));
}
function scopedQuery(organizer: Organizer, id: string) {
  if (!/^[a-f0-9]{24}$/.test(id)) missing();
  return InterviewLink.findOne({ _id: id, ...interviewLinkFilter(organizer) });
}
export async function readOrganizer(organizer: Organizer, id: string) {
  await connectMongoDB();
  return organizerView((await scopedQuery(organizer, id)) ?? missing());
}

function auditSummary(link: Link, slotId?: string) {
  return {
    scope: link.scope,
    coordinatorVisible: link.coordinatorVisible,
    state: link.state,
    slotCount: link.slots.length,
    noteLength: link.note.length,
    freeze: link.freeze?.toISOString() ?? null,
    revision: link.revision,
    ...(slotId && {
      slotId,
      booked: !!link.slots.find((slot) => slot.id === slotId)?.booking,
    }),
  };
}
function audit(
  organizer: Organizer,
  link: Link,
  operation: string,
  action: AuditAction,
  before?: ReturnType<typeof auditSummary>,
) {
  return {
    actor: organizer.actor,
    category: "interviews" as const,
    action,
    operation: "interviews." + operation,
    target: { type: "interview_link", id: String(link._id), label: link.title },
    before,
    after: auditSummary(link, before?.slotId),
  };
}

export async function createLink(
  organizer: Organizer,
  input: { title: string; scope: ProjectModuleName },
) {
  if (!organizer.scopes.includes(input.scope)) missing();
  await connectMongoDB();
  return mongoose.connection.withSession((session) =>
    auditedTransaction(session, async () => {
      const link = new InterviewLink({
        title: input.title,
        scope: input.scope,
        coordinatorVisible: organizer.isSeniorCoordinator,
        token: randomBytes(24).toString("hex"),
      });
      await link.save({ session });
      return {
        result: { id: String(link._id) },
        audit: audit(organizer, link, "create", "create"),
      };
    }),
  );
}

function applyEdit(link: Link, edit: Edit) {
  if (link.state === "archived" && edit.kind !== "evaluate")
    fail("CONFLICT", "This calendar is archived.");
  switch (edit.kind) {
    case "publish":
      if (link.state !== "draft")
        fail("CONFLICT", "Only a draft can be published.");
      link.state = "published";
      break;
    case "archive":
      if (link.state !== "published")
        fail("CONFLICT", "Only a published calendar can be archived.");
      link.state = "archived";
      break;
    case "settings":
      link.note = edit.note;
      link.freeze = edit.freeze ? new Date(edit.freeze) : null;
      break;
    case "schedule": {
      const moves = new Map(edit.move.map((s) => [s.id, s]));
      const removed = new Set(edit.remove);
      const ids = new Set(link.slots.map((s) => s.id));
      if (
        [...moves.keys(), ...removed].some((id) => !ids.has(id)) ||
        edit.move.some((s) => removed.has(s.id)) ||
        moves.size !== edit.move.length
      )
        fail("CONFLICT", "The selected slots have changed.");
      if (link.slots.some((s) => removed.has(s.id) && s.booking))
        fail("CONFLICT", "A booked slot cannot be removed.");
      for (const slot of link.slots) {
        const move = moves.get(slot.id);
        if (move) Object.assign(slot, { start: move.start, end: move.end });
      }
      link.slots = link.slots
        .filter((s) => !removed.has(s.id))
        .concat(
          edit.add.map((s) => ({ ...s, id: randomUUID(), booking: null })),
        )
        .sort((a, b) => a.start.localeCompare(b.start));
      break;
    }
    case "cancelBooking": {
      const slot = link.slots.find((s) => s.id === edit.id);
      if (!slot?.booking || slot.booking.bookingId !== edit.bookingId)
        fail("CONFLICT", "The booking changed. Review the latest schedule.");
      if (!canCancelBooking(link.state, slot, Date.now()))
        fail(
          "CONFLICT",
          "Only upcoming, unscored, pending bookings can be removed.",
        );
      slot.booking = null;
      break;
    }
    case "evaluate": {
      const booking = link.slots.find((s) => s.id === edit.id)?.booking;
      if (
        link.state === "draft" ||
        !booking ||
        booking.bookingId !== edit.bookingId
      )
        fail("CONFLICT", "Choose a booked interview.");
      booking.score = edit.score;
      booking.decision = edit.decision;
      break;
    }
  }
  const issue = scheduleIssue(
    link.slots,
    link.freeze?.toISOString() ?? null,
    link.state === "published",
  );
  if (issue) fail("VALIDATION_ERROR", issue);
}
export async function editLink(
  organizer: Organizer,
  id: string,
  revision: number,
  edit: Edit,
) {
  await connectMongoDB();
  return mongoose.connection.withSession((session) =>
    auditedTransaction(session, async () => {
      const link =
        (await scopedQuery(organizer, id).session(session)) ?? missing();
      if (link.revision !== revision)
        fail(
          "CONFLICT",
          "Another organizer changed the calendar. Review the latest version before saving.",
        );
      const before = auditSummary(
        link,
        edit.kind === "cancelBooking" ? edit.id : undefined,
      );
      applyEdit(link, edit);
      link.version++;
      link.revision++;
      await link.save({ session });
      return {
        result: organizerView(link),
        audit: audit(
          organizer,
          link,
          edit.kind,
          edit.kind === "publish" ? "publish" : "update",
          before,
        ),
      };
    }),
  );
}

export async function bookSlot(
  token: string,
  who: CampusIdentity,
  input: Claim,
) {
  for (let attempt = 0; attempt < 4; attempt++) {
    const link = await publishedLink(token);
    if (!link.freeze || +link.freeze <= Date.now())
      fail("CONFLICT", "Booking has closed.");
    const target = link.slots.find((s) => s.id === input.id);
    if (!target || target.start !== input.start || target.end !== input.end)
      fail(
        "CONFLICT",
        "This interview time changed. Review the new schedule and confirm again.",
      );
    if (target.booking && !owns(target.booking, who))
      fail("CONFLICT", "This interview has been booked.");
    const original = link.slots.find((s) => owns(s.booking, who));
    const booking: Booking = {
      ...who,
      bookingId: original?.booking?.bookingId ?? randomUUID(),
      name: input.name,
      phone: input.phone,
      branch: input.branch,
      score: original?.booking?.score ?? null,
      decision: original?.booking?.decision ?? "Pending",
    };
    if (original) original.booking = null;
    target.booking = booking;
    const updated = await InterviewLink.findOneAndUpdate(
      {
        _id: link._id,
        state: "published",
        version: link.version,
        $expr: { $gt: ["$freeze", "$$NOW"] },
      },
      { $set: { slots: link.slots }, $inc: { version: 1 } },
      { returnDocument: "after" },
    );
    if (updated) return participantView(updated, who);
  }
  await publishedLink(token);
  fail(
    "CONFLICT",
    "The calendar changed. Review the available times and try again.",
  );
}
