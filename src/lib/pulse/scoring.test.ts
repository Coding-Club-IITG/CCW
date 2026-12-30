import { describe, expect, it } from "vitest";

import {
  scoreResponse,
  isCorrectAnswer,
  scoreMcqAnswer,
  timeBasedScore,
} from "@/lib/pulse/scoring";
import {
  pulseMcqContentSchema,
  pulseSettingsSchema,
} from "@/lib/pulse/deckSchemas";

describe("versioned scoring", () => {
  const quiz = pulseSettingsSchema.parse({
    scoring: { penalty: 10, partialCredit: true, defaultPoints: 100 },
  }).scoring;
  const question = pulseMcqContentSchema.parse({
    text: "Pick two",
    options: ["A", "B", "C", "D"],
    correctOptions: [0, 2],
    multipleAnswers: true,
  });
  const timing = { questionDurationMs: 20_000, remainingActiveMs: 10_000 };
  const timed = { ...quiz, mode: "time_based" as const };
  it("uses quiz points when absent, rejects invalid points and preserves the legacy defaults", () => {
    const correct = { selectedOptions: [0, 2] };
    expect(
      scoreResponse({ ...quiz, defaultPoints: 45 }, question, correct)
        .scoreCents,
    ).toBe(4500);
    expect(scoreResponse({ mode: "full" }, question, correct).scoreCents).toBe(
      10000,
    );
    expect(
      scoreResponse({ mode: "full" }, question, { selectedOptions: [0] })
        .scoreCents,
    ).toBe(0);
    expect(() =>
      scoreResponse(quiz, { ...question, points: 101 }, correct),
    ).toThrow();
    expect(() =>
      scoreResponse(quiz, { ...question, penalty: 0.5 }, correct),
    ).toThrow();
  });
  it.each([
    [[0, 2], 10000],
    [[0], 5000],
    [[0, 1], 4000],
    [[0, 1, 2], 9000],
    [[1, 3], -2000],
    [[], 0],
  ] as const)(
    "scores fixed selections %j in hundredths",
    (selectedOptions, expected) => {
      expect(
        scoreResponse(quiz, question, { selectedOptions }).scoreCents,
      ).toBe(expected);
    },
  );
  it("weights credit before penalties and reproduces the result", () => {
    const answer = { selectedOptions: [0, 1], ...timing };
    const result = scoreResponse(timed, question, answer);
    expect(result).toEqual({
      scoringVersion: "v1",
      earnedCreditCents: 3750,
      penaltyCents: 1000,
      scoreCents: 2750,
      correct: false,
    });
    expect(scoreResponse(timed, question, answer)).toEqual(result);
    expect(
      scoreResponse(timed, question, { ...answer, selectedOptions: [2, 0] })
        .scoreCents,
    ).toBe(7500);
  });
  it("uses only remaining active time regardless of pauses", () => {
    const answer = {
      selectedOptions: [0, 2],
      questionDurationMs: 20_000,
      remainingActiveMs: 12_000,
    };
    const paused = { ...answer, submittedAt: 38_000 };
    expect(scoreResponse(timed, question, paused)).toEqual(
      scoreResponse(timed, question, answer),
    );
    expect(scoreResponse(timed, question, paused).scoreCents).toBe(8000);
  });
  it("resolves overrides, including false and zero, and charges a single exact-match penalty", () => {
    const answer = { selectedOptions: [0] };
    expect(
      scoreResponse(
        timed,
        { ...question, scoringMode: "full", partialCredit: false },
        answer,
      ).scoreCents,
    ).toBe(-1000);
    expect(
      scoreResponse(
        quiz,
        { ...question, penalty: 0, partialCredit: false },
        answer,
      ).scoreCents,
    ).toBe(0);
    expect(
      scoreResponse(quiz, { ...question, points: 30 }, answer).scoreCents,
    ).toBe(1500);
    const single = { ...question, correctOptions: [1], multipleAnswers: false };
    expect(scoreResponse(quiz, single, answer).scoreCents).toBe(-1000);
    expect(
      scoreResponse(quiz, single, { selectedOptions: [1] }).scoreCents,
    ).toBe(10000);
  });
  it.each([
    [0, 0],
    [0.5, 5000],
    [1, 10000],
  ])(
    "honors a minimum factor of %s at the deadline",
    (minimumSpeedFactor, expected) => {
      expect(
        scoreResponse(
          timed,
          { ...question, minimumSpeedFactor },
          { ...timing, remainingActiveMs: 0, selectedOptions: [0, 2] },
        ).scoreCents,
      ).toBe(expected);
    },
  );
  it("rounds half up once, including repeating fractions", () => {
    const answer = { selectedOptions: [0], ...timing };
    expect(
      scoreResponse(
        timed,
        { ...question, points: 1, correctOptions: [0, 1] },
        answer,
      ).scoreCents,
    ).toBe(38);
    expect(
      scoreResponse(
        timed,
        {
          ...question,
          points: 1,
          correctOptions: [0, 1, 2],
          minimumSpeedFactor: 0,
        },
        answer,
      ).scoreCents,
    ).toBe(17);
  });
  it("ignores timing and penalties on polls", () => {
    expect(
      scoreResponse(
        timed,
        { ...question, poll: true, correctOptions: [] },
        { selectedOptions: [0] },
      ).scoreCents,
    ).toBe(0);
  });
  it.each([
    {},
    { questionDurationMs: 0 },
    { questionDurationMs: -1 },
    { remainingActiveMs: -1 },
    { remainingActiveMs: 20_001 },
    { remainingActiveMs: NaN },
    { remainingActiveMs: null },
  ])("rejects invalid speed timing %o", (invalid) => {
    const answer = {
      selectedOptions: [0],
      ...(Object.keys(invalid).length ? timing : {}),
      ...invalid,
    };
    expect(() => scoreResponse(timed, question, answer)).toThrow(/timing/);
  });
  it("rejects duplicate, invalid and out-of-range selections and empty keys", () => {
    for (const selectedOptions of [[0, 0], [-1], [0.1], [4]])
      expect(() =>
        scoreResponse(quiz, question, { selectedOptions }),
      ).toThrow();
    expect(() =>
      scoreResponse(
        quiz,
        { ...question, correctOptions: [] },
        { selectedOptions: [1] },
      ),
    ).toThrow();
  });
});

const content = (over: object = {}) => ({
  correctOptions: [1],
  poll: false,
  points: 100,
  ...over,
});

describe("isCorrectAnswer", () => {
  it("needs the exact set of correct options", () => {
    expect(isCorrectAnswer(content(), [1])).toBe(true);
    expect(isCorrectAnswer(content(), [0])).toBe(false);
    expect(isCorrectAnswer(content(), [0, 1])).toBe(false);
    expect(isCorrectAnswer(content(), [])).toBe(false);
    expect(isCorrectAnswer(content({ correctOptions: [0, 2] }), [2, 0])).toBe(
      true,
    );
    expect(isCorrectAnswer(content({ correctOptions: [0, 2] }), [0])).toBe(
      false,
    );
  });

  it("never marks a poll correct", () => {
    expect(
      isCorrectAnswer(content({ poll: true, correctOptions: [] }), []),
    ).toBe(false);
  });
});

describe("timeBasedScore", () => {
  it("is 100% at the start, 75% halfway and 50% at the deadline", () => {
    expect(timeBasedScore(100, 0, 20_000)).toBe(100);
    expect(timeBasedScore(100, 10_000, 20_000)).toBe(75);
    expect(timeBasedScore(100, 20_000, 20_000)).toBe(50);
  });

  it("falls linearly in between", () => {
    expect(timeBasedScore(100, 5_000, 20_000)).toBe(88); // 87.5 rounds up
    expect(timeBasedScore(100, 15_000, 20_000)).toBe(63); // 62.5 rounds up
    expect(timeBasedScore(60, 10_000, 20_000)).toBe(45);
  });

  it("clamps elapsed time to the question window", () => {
    expect(timeBasedScore(100, -500, 20_000)).toBe(100);
    expect(timeBasedScore(100, 99_000, 20_000)).toBe(50);
    expect(timeBasedScore(100, Number.NaN, 20_000)).toBe(50);
  });

  it("falls back to the 50% floor without a valid time limit", () => {
    expect(timeBasedScore(100, 0, 0)).toBe(50);
    expect(timeBasedScore(100, 0, -1)).toBe(50);
  });

  it("never goes below half or above the question's points", () => {
    for (let elapsed = 0; elapsed <= 30_000; elapsed += 250) {
      const score = timeBasedScore(100, elapsed, 30_000);
      expect(score).toBeGreaterThanOrEqual(50);
      expect(score).toBeLessThanOrEqual(100);
    }
  });
});

describe("scoreMcqAnswer", () => {
  it("full mode awards all the points to a correct answer regardless of time", () => {
    expect(
      scoreMcqAnswer({
        mode: "full",
        content: content(),
        selected: [1],
        elapsedMs: 19_000,
        limitMs: 20_000,
      }),
    ).toBe(100);
    expect(
      scoreMcqAnswer({
        mode: "full",
        content: content({ points: 40 }),
        selected: [1],
      }),
    ).toBe(40);
  });

  it("time-based mode scales a correct answer by the time used", () => {
    expect(
      scoreMcqAnswer({
        mode: "time_based",
        content: content(),
        selected: [1],
        elapsedMs: 10_000,
        limitMs: 20_000,
      }),
    ).toBe(75);
  });

  it("scores a wrong answer, no answer, or a poll as 0 in either mode: no negative marking", () => {
    for (const mode of ["full", "time_based"] as const) {
      expect(
        scoreMcqAnswer({
          mode,
          content: content(),
          selected: [0],
          elapsedMs: 0,
          limitMs: 20_000,
        }),
      ).toBe(0);
      expect(
        scoreMcqAnswer({
          mode,
          content: content(),
          selected: [],
          elapsedMs: 0,
          limitMs: 20_000,
        }),
      ).toBe(0);
      expect(
        scoreMcqAnswer({
          mode,
          content: content({ poll: true, correctOptions: [] }),
          selected: [0],
          elapsedMs: 0,
          limitMs: 20_000,
        }),
      ).toBe(0);
    }
    // An incomplete multiple-answer selection is wrong, and still scores 0.
    expect(
      scoreMcqAnswer({
        mode: "full",
        content: content({ correctOptions: [0, 1] }),
        selected: [0],
      }),
    ).toBe(0);
  });

  it("never returns a negative score", () => {
    for (const selected of [[], [0], [1], [0, 1]])
      for (const elapsedMs of [0, 10_000, 99_000])
        for (const mode of ["full", "time_based"] as const)
          expect(
            scoreMcqAnswer({
              mode,
              content: content(),
              selected,
              elapsedMs,
              limitMs: 20_000,
            }),
          ).toBeGreaterThanOrEqual(0);
  });

  it("respects per-slide scoringMode overrides", () => {
    expect(
      scoreMcqAnswer({
        mode: "time_based",
        content: content({ scoringMode: "full" }),
        selected: [1],
        elapsedMs: 20_000,
        limitMs: 20_000,
      }),
    ).toBe(100);
    expect(
      scoreMcqAnswer({
        mode: "full",
        content: content({ scoringMode: "time_based" }),
        selected: [1],
        elapsedMs: 10_000,
        limitMs: 20_000,
      }),
    ).toBe(75);
  });
});
