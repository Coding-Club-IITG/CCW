import mongoose from "mongoose";

import dbConnect from "@/lib/mongodb";
import type { PulseResponseEntry } from "@/lib/pulse/responses/submission";
import PulseResponse from "@/models/PulseResponse";

/** The locked answer of one participant, as handed to persistence and scoring. */
export type PulseFinalResponse = {
  quizId: string;
  slideId: string;
  participantId: string;
  selectedOptions: number[];
  revision: number;
  generation: number;
  firstSubmittedAt: Date;
  submittedAt: Date;
  lockedAt: Date;
  remainingActiveMs: number | null;
  questionDurationMs: number | null;
  /** Active time used before answering (duration - remaining). Null when untimed. */
  elapsedActiveMs: number | null;
};

export function toFinalResponse(
  quizId: string,
  entry: PulseResponseEntry,
  lockedAt: Date,
): PulseFinalResponse {
  const { remainingActiveMs, questionDurationMs } = entry;
  return {
    quizId,
    slideId: entry.slideId,
    participantId: entry.participantId,
    selectedOptions: [...entry.selectedOptions],
    revision: entry.revision,
    generation: entry.generation,
    firstSubmittedAt: new Date(entry.firstReceivedAt),
    submittedAt: new Date(entry.receivedAt),
    lockedAt,
    remainingActiveMs,
    questionDurationMs,
    elapsedActiveMs:
      remainingActiveMs !== null && questionDurationMs !== null
        ? Math.min(
            Math.max(questionDurationMs - remainingActiveMs, 0),
            questionDurationMs,
          )
        : null,
  };
}

/** Durable store of final answers. Writes must be idempotent: a retry repeats the same values. */
export interface PulseResponseRepository {
  saveFinalResponses(responses: readonly PulseFinalResponse[]): Promise<void>;
}

/**
 * MongoDB `PulseResponse` repository. Upserts on the unique
 * (quizId, slideId, participantId) index with absolute `$set` values, so
 * repeating a save after a failure changes nothing. Score fields are left to 5.4.
 */
export function createMongoPulseResponseRepository(): PulseResponseRepository {
  return {
    async saveFinalResponses(responses) {
      if (!responses.length) return;
      await dbConnect();
      const operations = responses.map((response) => ({
        updateOne: {
          filter: {
            quizId: new mongoose.Types.ObjectId(response.quizId),
            slideId: response.slideId,
            participantId: new mongoose.Types.ObjectId(response.participantId),
          },
          update: {
            $set: {
              answer: {
                selectedOptions: response.selectedOptions,
                editState: "final" as const,
                revision: response.revision,
              },
              timestamps: {
                firstSubmittedAt: response.firstSubmittedAt,
                submittedAt: response.submittedAt,
                lockedAt: response.lockedAt,
              },
              timing: {
                generation: response.generation,
                remainingActiveMs: response.remainingActiveMs,
                questionDurationMs: response.questionDurationMs,
              },
            },
          },
          upsert: true,
        },
      }));
      try {
        await PulseResponse.bulkWrite(operations, { ordered: false });
      } catch (error) {
        // Two concurrent upserts of the same new document can race on the unique
        // index. The loser's values are identical, so one retry settles it.
        if ((error as { code?: number }).code !== 11000) throw error;
        await PulseResponse.bulkWrite(operations, { ordered: false });
      }
    },
  };
}
