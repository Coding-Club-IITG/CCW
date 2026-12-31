import { describe, expect, it } from "vitest";

import { PULSE_COMMAND_PERMISSION_CHECKS } from "@/lib/pulse/realtime/permissions";
import { PULSE_REALTIME_ERROR_SPECS } from "@/lib/pulse/realtime/protocol";
import {
  PULSE_SUBMIT_ANSWER_COMMAND,
  pulseSubmitAnswerPayloadSchema,
  submitAnswerResult,
  submitRejection,
  validateSelection,
  type PulseResponseEntry,
} from "@/lib/pulse/responses/submission";

const payload = { slideId: "q1", selectedOptions: [1], baseRevision: 0 };

describe("submit answer payload", () => {
  it("uses the command name in the 4.2 permission table", () => {
    expect(
      PULSE_COMMAND_PERMISSION_CHECKS[PULSE_SUBMIT_ANSWER_COMMAND],
    ).toBeDefined();
  });

  it("accepts a selection and a base revision", () => {
    expect(pulseSubmitAnswerPayloadSchema.parse(payload)).toEqual(payload);
  });

  it("rejects client-supplied identity, timing and score fields", () => {
    for (const extra of [
      { participantId: "p2" },
      { userId: "u1" },
      { submittedAt: "2026-01-01T00:00:00Z" },
      { score: 100 },
      { revision: 5 },
    ])
      expect(
        pulseSubmitAnswerPayloadSchema.safeParse({ ...payload, ...extra })
          .success,
      ).toBe(false);
  });

  it("rejects empty, fractional, negative and missing values", () => {
    for (const bad of [
      { ...payload, selectedOptions: [] },
      { ...payload, selectedOptions: [1.5] },
      { ...payload, selectedOptions: [-1] },
      { ...payload, baseRevision: -1 },
      { slideId: "q1", selectedOptions: [1] },
      { ...payload, slideId: "" },
    ])
      expect(pulseSubmitAnswerPayloadSchema.safeParse(bad).success).toBe(false);
  });
});

describe("validateSelection", () => {
  const single = { optionCount: 4, multipleAnswers: false };
  const multi = { optionCount: 4, multipleAnswers: true };

  it("allows one option for single choice and several for multiple choice", () => {
    expect(validateSelection(single, [3])).toBeNull();
    expect(validateSelection(multi, [0, 2, 3])).toBeNull();
  });

  it("rejects repeats, unknown options and extra choices", () => {
    expect(validateSelection(multi, [1, 1])).toMatch(/only once/);
    expect(validateSelection(single, [4])).toMatch(/does not exist/);
    expect(validateSelection(single, [0, 1])).toMatch(/exactly one/);
  });
});

describe("acknowledgements", () => {
  const entry: PulseResponseEntry = {
    participantId: "p1",
    slideId: "q1",
    generation: 1,
    selectedOptions: [2],
    revision: 2,
    receivedAt: Date.UTC(2026, 11, 22, 10, 0, 5),
    firstReceivedAt: Date.UTC(2026, 11, 22, 10, 0, 1),
    remainingActiveMs: 15_000,
    questionDurationMs: 20_000,
    locked: false,
    idempotencyKey: "k2",
    payloadHash: "hash",
  };

  it("returns only the participant's own accepted answer", () => {
    expect(submitAnswerResult(entry)).toEqual({
      status: "accepted",
      slideId: "q1",
      revision: 2,
      selectedOptions: [2],
      locked: false,
      editable: true,
      receivedAt: "2026-12-22T10:00:05.000Z",
    });
  });

  it("maps rejections to stable error codes", () => {
    expect(submitRejection("PAUSED")).toMatchObject({
      code: "PULSE_QUIZ_PAUSED",
      retryable: true,
    });
    expect(submitRejection("EXPIRED").code).toBe("PULSE_DEADLINE_EXPIRED");
    expect(submitRejection("CLOSED").code).toBe("PULSE_DEADLINE_EXPIRED");
    expect(submitRejection("SLIDE_CHANGED").code).toBe("PULSE_SLIDE_CHANGED");
    expect(submitRejection("ALREADY_SUBMITTED").code).toBe(
      "PULSE_ALREADY_SUBMITTED",
    );
    expect(submitRejection("STALE_REVISION")).toMatchObject({
      code: "PULSE_VERSION_CONFLICT",
      retryable: false,
    });
    expect(PULSE_REALTIME_ERROR_SPECS.PULSE_DEADLINE_EXPIRED.retryable).toBe(
      false,
    );
  });
});
