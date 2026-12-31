import mongoose from "mongoose";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";

import {
  createMongoPulseResponseRepository,
  type PulseFinalResponse,
} from "@/lib/pulse/responses/responseRepository";
import PulseResponse from "@/models/PulseResponse";

import { startTestMongo, stopTestMongo } from "../utils/mongodb";

vi.mock("@/lib/mongodb", () => ({
  dbConnect: async () => undefined,
  default: async () => undefined,
}));

const quizId = new mongoose.Types.ObjectId().toString();
const at = (seconds: number) =>
  new Date(Date.UTC(2026, 11, 22, 10, 0, seconds));

function finalResponse(
  participantId: string,
  extra: Partial<PulseFinalResponse> = {},
): PulseFinalResponse {
  return {
    quizId,
    slideId: "q1",
    participantId,
    selectedOptions: [1],
    revision: 1,
    generation: 1,
    firstSubmittedAt: at(1),
    submittedAt: at(1),
    lockedAt: at(20),
    remainingActiveMs: 19_000,
    questionDurationMs: 20_000,
    elapsedActiveMs: 1_000,
    ...extra,
  };
}

beforeAll(async () => {
  await startTestMongo();
  await PulseResponse.init();
});

afterAll(stopTestMongo);

describe("MongoDB PulseResponse repository", () => {
  it("saves one final answer per participant and repeats saves without duplicates", async () => {
    const repository = createMongoPulseResponseRepository();
    const p1 = new mongoose.Types.ObjectId().toString();
    const p2 = new mongoose.Types.ObjectId().toString();
    const batch = [
      finalResponse(p1, {
        selectedOptions: [2],
        revision: 3,
        submittedAt: at(9),
      }),
      finalResponse(p2),
    ];

    await repository.saveFinalResponses(batch);
    // A retried close and a concurrent close write the same values again.
    await Promise.all([
      repository.saveFinalResponses(batch),
      repository.saveFinalResponses(batch),
    ]);

    const saved = await PulseResponse.find({ quizId }).lean();
    expect(saved).toHaveLength(2);
    const first = saved.find((doc) => doc.participantId.toString() === p1)!;
    expect(first.answer).toEqual({
      selectedOptions: [2],
      editState: "final",
      revision: 3,
    });
    expect(first.timestamps).toEqual({
      firstSubmittedAt: at(1),
      submittedAt: at(9),
      lockedAt: at(20),
    });
    expect(first.timing).toEqual({
      generation: 1,
      remainingActiveMs: 19_000,
      questionDurationMs: 20_000,
    });
    expect(first.score ?? null).toBeNull();
  });

  it("does nothing for a slide without answers", async () => {
    await expect(
      createMongoPulseResponseRepository().saveFinalResponses([]),
    ).resolves.toBeUndefined();
  });
});
