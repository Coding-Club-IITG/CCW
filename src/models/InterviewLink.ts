import mongoose, { Schema } from "mongoose";
import {
  INTERVIEW_BRANCHES,
  INTERVIEW_DECISIONS,
  INTERVIEW_STATES,
  PROJECT_MODULES,
} from "@/lib/constants";
import type { Booking, OrganizerView, Slot } from "@/lib/interviews/types";

type InterviewLinkRecord = Pick<
  OrganizerView,
  "title" | "scope" | "state" | "token" | "revision" | "note"
> & {
  coordinatorVisible: boolean;
  freeze: Date | null;
  slots: (Slot & { booking: Booking | null })[];
  version: number;
};
const requiredText = { type: String, required: true };
const booking = new Schema<Booking>(
  {
    bookingId: requiredText,
    tenant: requiredText,
    subject: requiredText,
    email: requiredText,
    name: requiredText,
    phone: requiredText,
    branch: { ...requiredText, enum: Object.keys(INTERVIEW_BRANCHES) },
    decision: { ...requiredText, enum: INTERVIEW_DECISIONS },
    score: { type: Number, min: 0, max: 10, default: null },
  },
  { _id: false },
);
const slot = new Schema(
  {
    id: requiredText,
    start: requiredText,
    end: requiredText,
    booking: { type: booking, default: null },
  },
  { _id: false },
);
const schema = new Schema<InterviewLinkRecord>(
  {
    title: requiredText,
    scope: { ...requiredText, enum: PROJECT_MODULES, index: true },
    coordinatorVisible: { type: Boolean, required: true, immutable: true },
    token: { ...requiredText, unique: true },
    state: { ...requiredText, enum: INTERVIEW_STATES, default: "draft" },
    freeze: { type: Date, default: null },
    note: { type: String, default: "" },
    slots: { type: [slot], default: [] },
    revision: { type: Number, default: 0 },
    version: { type: Number, default: 0 },
  },
  { versionKey: false, timestamps: true },
);
schema.index(
  { "slots.booking.tenant": 1, "slots.booking.subject": 1 },
  { partialFilterExpression: { state: "published" } },
);

export default (mongoose.models.InterviewLink as
  mongoose.Model<InterviewLinkRecord> | undefined) ??
  mongoose.model<InterviewLinkRecord>("InterviewLink", schema);
