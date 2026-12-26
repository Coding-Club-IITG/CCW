import mongoose from "mongoose";

const { Schema } = mongoose;
const { ObjectId } = Schema.Types;

// One participant's final answer to one host-paced question (design doc §6.4).
// Written once responses for the slide close; live answers stay in Redis until then.
// `correctness` and `score` are filled by scoring (Phase 5.4).

const AnswerSchema = new Schema(
  {
    selectedOptions: {
      type: [{ type: Number, min: 0 }],
      required: true,
      validate: {
        validator: (value: number[]) =>
          value.length > 0 && new Set(value).size === value.length,
        message: "Selected options must be a non-empty list without repeats.",
      },
    },
    editState: { type: String, enum: ["final"], default: "final" },
    /** The accepted revision that became final (1 for the first answer). */
    revision: { type: Number, required: true, min: 1 },
  },
  { _id: false },
);

const TimestampsSchema = new Schema(
  {
    /** Server receipt time of the first accepted revision. */
    firstSubmittedAt: { type: Date, required: true },
    /** Server receipt time of the final revision. */
    submittedAt: { type: Date, required: true },
    /** When responses for the slide closed. */
    lockedAt: { type: Date, required: true },
  },
  { _id: false },
);

const TimingSchema = new Schema(
  {
    /** Active-question generation the answer was accepted in. */
    generation: { type: Number, required: true, min: 0 },
    /** Active (unpaused) time left on the question timer when received. Null when untimed. */
    remainingActiveMs: { type: Number, default: null },
    /** Effective question time limit. Null when untimed. */
    questionDurationMs: { type: Number, default: null },
  },
  { _id: false },
);

const ScoreSchema = new Schema(
  {
    awarded: { type: Number, required: true },
    scoringVersion: { type: String, required: true },
  },
  { _id: false },
);

const PulseResponseSchema = new Schema(
  {
    quizId: { type: ObjectId, ref: "PulseQuiz", required: true },
    slideId: { type: String, required: true, maxlength: 128 },
    participantId: { type: ObjectId, ref: "PulseParticipant", required: true },
    answer: { type: AnswerSchema, required: true },
    timestamps: { type: TimestampsSchema, required: true },
    timing: { type: TimingSchema, required: true },
    correctness: { type: Boolean, default: null },
    score: { type: ScoreSchema, default: null },
  },
  { timestamps: true },
);

PulseResponseSchema.index(
  { quizId: 1, slideId: 1, participantId: 1 },
  { unique: true },
);
PulseResponseSchema.index({ quizId: 1, participantId: 1 });

export type PulseResponseRecord = mongoose.InferSchemaType<
  typeof PulseResponseSchema
> & {
  createdAt: Date;
  updatedAt: Date;
};

const PulseResponse =
  (mongoose.models.PulseResponse as
    mongoose.Model<PulseResponseRecord> | undefined) ||
  mongoose.model<PulseResponseRecord>(
    "PulseResponse",
    PulseResponseSchema,
    "pulse_responses",
  );

export default PulseResponse;
