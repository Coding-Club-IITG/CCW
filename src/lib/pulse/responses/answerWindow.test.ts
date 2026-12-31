import { describe, expect, it } from "vitest";

import { pulseSlideSchema } from "@/lib/pulse/deckSchemas";
import {
  buildPulseAnswerWindow,
  evaluateAnswerWindow,
  isBeforeDeadline,
  pulseAnswerWindowSchema,
  type PulseAnswerWindow,
} from "@/lib/pulse/responses/answerWindow";

const window = (extra: Partial<PulseAnswerWindow> = {}): PulseAnswerWindow => ({
  slideId: "q1",
  generation: 3,
  responsesOpen: true,
  paused: false,
  questionDeadlineAt: 10_000,
  overallDeadlineAt: 60_000,
  questionDurationMs: 20_000,
  allowAnswerEditing: false,
  optionCount: 4,
  multipleAnswers: false,
  ...extra,
});

const open = (
  extra: Partial<Parameters<typeof evaluateAnswerWindow>[0]> = {},
) =>
  evaluateAnswerWindow({
    status: "live",
    activeSlideId: "q1",
    window: window(),
    slideId: "q1",
    generation: 3,
    receivedAt: 5_000,
    ...extra,
  });

describe("deadline boundary rule", () => {
  it("accepts strictly before the deadline and rejects at or after it", () => {
    expect(isBeforeDeadline(9_999, 10_000)).toBe(true);
    expect(isBeforeDeadline(10_000, 10_000)).toBe(false);
    expect(isBeforeDeadline(10_001, 10_000)).toBe(false);
  });

  it("never expires without a deadline", () => {
    expect(isBeforeDeadline(Number.MAX_SAFE_INTEGER, null)).toBe(true);
    expect(isBeforeDeadline(Number.MAX_SAFE_INTEGER, undefined)).toBe(true);
  });
});

describe("evaluateAnswerWindow", () => {
  it("is open for the active slide before its deadlines", () => {
    expect(open()).toBe("open");
  });

  it("reports a pause before anything else, so the client can retry later", () => {
    expect(open({ status: "paused", slideId: "other" })).toBe("paused");
    expect(open({ window: window({ paused: true }) })).toBe("paused");
  });

  it("is closed when the quiz is not live", () => {
    for (const status of ["lobby_open", "interaction_locked", "completed"])
      expect(open({ status })).toBe("closed");
  });

  it("rejects another slide, a missing window or an older generation", () => {
    expect(open({ slideId: "q2" })).toBe("slide_changed");
    expect(open({ activeSlideId: "q2" })).toBe("slide_changed");
    expect(open({ window: null })).toBe("slide_changed");
    expect(open({ generation: 2 })).toBe("slide_changed");
  });

  it("is closed once responses close, even before the deadline", () => {
    expect(open({ closed: true })).toBe("closed");
    expect(open({ window: window({ responsesOpen: false }) })).toBe("closed");
  });

  it("expires at the question deadline or the overall deadline", () => {
    expect(open({ receivedAt: 9_999 })).toBe("open");
    expect(open({ receivedAt: 10_000 })).toBe("expired");
    expect(
      open({
        window: window({ questionDeadlineAt: null, overallDeadlineAt: 7_000 }),
        receivedAt: 7_000,
      }),
    ).toBe("expired");
  });

  it("keeps untimed questions open until closed", () => {
    expect(
      open({
        window: window({ questionDeadlineAt: null, overallDeadlineAt: null }),
        receivedAt: 1e12,
      }),
    ).toBe("open");
  });
});

describe("buildPulseAnswerWindow", () => {
  const mcq = pulseSlideSchema.parse({
    slideId: "q1",
    order: 0,
    type: "mcq",
    content: {
      text: "Pick",
      options: ["a", "b", "c"],
      correctOptions: [0, 2],
      multipleAnswers: true,
    },
  });

  it("derives the deadline and option rules from the slide", () => {
    const built = buildPulseAnswerWindow(mcq, {
      generation: 1,
      startedAt: 1_000,
      questionDurationMs: 20_000,
      overallDeadlineAt: 50_000,
      allowAnswerEditing: true,
    });
    expect(pulseAnswerWindowSchema.parse(built)).toEqual({
      slideId: "q1",
      generation: 1,
      responsesOpen: true,
      paused: false,
      questionDeadlineAt: 21_000,
      overallDeadlineAt: 50_000,
      questionDurationMs: 20_000,
      allowAnswerEditing: true,
      optionCount: 3,
      multipleAnswers: true,
    });
  });

  it("creates no question deadline for untimed questions and no window for info slides", () => {
    expect(
      buildPulseAnswerWindow(mcq, {
        generation: 1,
        startedAt: 1_000,
        questionDurationMs: null,
        overallDeadlineAt: null,
        allowAnswerEditing: false,
      }),
    ).toMatchObject({ questionDeadlineAt: null, questionDurationMs: null });
    const info = pulseSlideSchema.parse({
      slideId: "i1",
      order: 1,
      type: "info",
      content: { markdown: "Hello" },
    });
    expect(
      buildPulseAnswerWindow(info, {
        generation: 1,
        startedAt: 0,
        questionDurationMs: 5_000,
        overallDeadlineAt: null,
        allowAnswerEditing: false,
      }),
    ).toBeNull();
  });
});
