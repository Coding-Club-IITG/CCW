import mongoose from "mongoose";

import { PULSE_PARTICIPANT_REGISTRATION_STATES } from "@/lib/pulse/constants";

const { Schema } = mongoose;
const { ObjectId, Mixed } = Schema.Types;

const ParticipantIdentitySchema = new Schema(
  {
    iitgUserId: { type: String, required: true, trim: true, maxlength: 256 },
    email: {
      type: String,
      required: true,
      trim: true,
      lowercase: true,
      maxlength: 256,
    },
    displayName: { type: String, required: true, trim: true, maxlength: 256 },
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

const PulseParticipantSchema = new Schema(
  {
    quizId: { type: ObjectId, ref: "PulseQuiz", required: true },
    identity: { type: ParticipantIdentitySchema, required: true },
    state: {
      type: ParticipantStateSchema,
      required: true,
      default: () => ({}),
    },
    registrationResponses: { type: Mixed, default: {} },
    registeredAt: { type: Date, required: true, default: Date.now },
  },
  { timestamps: true, minimize: false },
);

PulseParticipantSchema.index(
  { quizId: 1, "identity.iitgUserId": 1 },
  { unique: true },
);
PulseParticipantSchema.index({
  quizId: 1,
  "state.blocked": 1,
  "state.removed": 1,
});
PulseParticipantSchema.index({ quizId: 1, createdAt: 1 });

export type PulseParticipantRecord = mongoose.InferSchemaType<
  typeof PulseParticipantSchema
> & {
  createdAt: Date;
  updatedAt: Date;
};

const PulseParticipant =
  (mongoose.models.PulseParticipant as
    | mongoose.Model<PulseParticipantRecord>
    | undefined) ||
  mongoose.model<PulseParticipantRecord>(
    "PulseParticipant",
    PulseParticipantSchema,
    "pulse_participants",
  );

export default PulseParticipant;
