import mongoose from "mongoose";

import {
  PULSE_DISPLAY_NAME_MAX_LENGTH,
  PULSE_PARTICIPANT_PRESENCE_STATES,
  PULSE_PARTICIPANT_REGISTRATION_STATES,
} from "@/lib/pulse/constants";

const { Schema } = mongoose;
const { ObjectId, Mixed } = Schema.Types;

// IITG identity only: guests (guestId, recovery tokens) are deferred. A participant
// rejoins through their verified Microsoft session, keyed by `iitgUserId`.
const ParticipantIdentitySchema = new Schema(
  {
    type: { type: String, enum: ["iitg"], required: true, default: "iitg" },
    iitgUserId: { type: String, required: true, trim: true, maxlength: 256 },
    // Private: for host management views only, never shown to other participants.
    email: {
      type: String,
      required: true,
      trim: true,
      lowercase: true,
      maxlength: 256,
    },
    displayName: {
      type: String,
      required: true,
      trim: true,
      maxlength: PULSE_DISPLAY_NAME_MAX_LENGTH,
    },
    visibleSuffix: { type: String, required: true, match: /^#\d{4}$/ },
    visibleName: { type: String, required: true },
  },
  { _id: false },
);

const ParticipantStateSchema = new Schema(
  {
    registration: {
      type: String,
      enum: PULSE_PARTICIPANT_REGISTRATION_STATES,
      required: true,
      default: "registered",
    },
    // Durable boundary only; live presence is kept in Redis.
    presence: {
      type: String,
      enum: PULSE_PARTICIPANT_PRESENCE_STATES,
      default: "offline",
    },
    removed: { type: Boolean, required: true, default: false },
    removedAt: { type: Date, default: null },
    removedBy: { type: ObjectId, ref: "User", default: null },
    blocked: { type: Boolean, required: true, default: false },
    blockedAt: { type: Date, default: null },
    blockedBy: { type: ObjectId, ref: "User", default: null },
    unblockedAt: { type: Date, default: null },
    unblockedBy: { type: ObjectId, ref: "User", default: null },
  },
  { _id: false },
);

const ProgressSchema = new Schema(
  {
    currentSlideId: { type: String, default: null },
    completedSlideIds: { type: [String], default: [] },
    lastCheckpointAt: { type: Date, default: null },
  },
  { _id: false },
);

const ResultSchema = new Schema(
  {
    score: { type: Number, default: 0, validate: Number.isFinite },
    finalScore: {
      type: Number,
      default: null,
      validate: (value: number | null) =>
        value === null || Number.isFinite(value),
    },
    finalRank: { type: Number, min: 1, default: null },
  },
  { _id: false },
);

const PulseParticipantSchema = new Schema(
  {
    quizId: { type: ObjectId, ref: "PulseQuiz", required: true },
    identity: { type: ParticipantIdentitySchema, required: true },
    // Validated against the quiz's frozen `registration.fields` before every write.
    registrationResponses: { type: Mixed, default: {} },
    registeredAt: { type: Date, required: true, default: Date.now },
    state: {
      type: ParticipantStateSchema,
      required: true,
      default: () => ({}),
    },
    progress: { type: ProgressSchema, default: () => ({}) },
    result: { type: ResultSchema, default: () => ({}) },
  },
  { timestamps: true, minimize: false },
);

// One record per IITG user per quiz: retries and re-registration reuse it.
PulseParticipantSchema.index(
  { quizId: 1, "identity.iitgUserId": 1 },
  { unique: true },
);
// Keeps every visible label in a quiz unique while display names may repeat.
PulseParticipantSchema.index(
  { quizId: 1, "identity.visibleSuffix": 1 },
  { unique: true },
);
PulseParticipantSchema.index({ quizId: 1, "state.registration": 1 });
PulseParticipantSchema.index({
  quizId: 1,
  "state.blocked": 1,
  "state.removed": 1,
});
PulseParticipantSchema.index({ quizId: 1, createdAt: 1 });
PulseParticipantSchema.index({ quizId: 1, "result.score": -1 });

export type PulseParticipantRecord = mongoose.InferSchemaType<
  typeof PulseParticipantSchema
> & {
  createdAt: Date;
  updatedAt: Date;
};

const PulseParticipant =
  (mongoose.models.PulseParticipant as
    mongoose.Model<PulseParticipantRecord> | undefined) ||
  mongoose.model<PulseParticipantRecord>(
    "PulseParticipant",
    PulseParticipantSchema,
    "pulse_participants",
  );

export default PulseParticipant;
