import mongoose from "mongoose";
import { describe, expect, it } from "vitest";

import PulseResponse from "@/models/PulseResponse";

const id = () => new mongoose.Types.ObjectId();
const at = new Date("2026-12-22T10:00:00Z");

const base = (extra: Record<string, unknown> = {}) => ({
  quizId: id(),
  slideId: "q1",
  participantId: id(),
  answer: { selectedOptions: [2], revision: 1 },
  timestamps: { firstSubmittedAt: at, submittedAt: at, lockedAt: at },
  timing: {
    generation: 1,
    remainingActiveMs: 8_000,
    questionDurationMs: 20_000,
  },
  ...extra,
});

describe("PulseResponse schema", () => {
  it("stores a final answer with unscored defaults", async () => {
    const response = new PulseResponse(base());
    await expect(response.validate()).resolves.toBeUndefined();
    expect(response.answer?.editState).toBe("final");
    expect(response.correctness).toBeNull();
    expect(response.score).toBeNull();
  });

  it("rejects empty or repeated selections and a zero revision", async () => {
    for (const answer of [
      { selectedOptions: [], revision: 1 },
      { selectedOptions: [1, 1], revision: 1 },
      { selectedOptions: [1], revision: 0 },
    ])
      await expect(
        new PulseResponse(base({ answer })).validate(),
      ).rejects.toThrow();
  });

  it("keeps one response per quiz, slide and participant", () => {
    expect(PulseResponse.schema.indexes()).toContainEqual([
      { quizId: 1, slideId: 1, participantId: 1 },
      expect.objectContaining({ unique: true }),
    ]);
  });
});
