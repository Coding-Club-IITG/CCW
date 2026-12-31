import { describe, expect, it } from "vitest";

import { zodIssuesToFields } from "@/lib/api/result";
import {
  isPulseQuizEditable,
  PULSE_QUIZ_STATUSES,
} from "@/lib/pulse/constants";
import {
  defaultPulseConfig,
  hasUnsupportedSlides,
  normalizeRawSlides,
  normalizeSlideOrder,
  pulseCompleteDeckSchema,
  pulseDeckSchema,
  pulseDeckSchemaForStatus,
  pulseSlideSchema,
  readStoredConfig,
  readStoredSlides,
  type PulseSlide,
} from "@/lib/pulse/deckSchemas";

const info = (content: object = {}, over: object = {}) => ({
  slideId: "s1",
  order: 0,
  type: "info",
  content: { markdown: "# Hi", ...content },
  ...over,
});
const mcq = (content: object = {}, over: object = {}) => ({
  slideId: "s2",
  order: 1,
  type: "mcq",
  content: {
    text: "2 + 2?",
    options: ["3", "4"],
    correctOptions: [1],
    multipleAnswers: false,
    poll: false,
    points: 100,
    timerSeconds: null,
    ...content,
  },
  ...over,
});
const deck = (over: Record<string, unknown> = {}) => ({
  slides: [info(), mcq()],
  ...defaultPulseConfig(),
  ...over,
});
function fields(input: unknown) {
  const parsed = pulseDeckSchema.safeParse(input);
  return parsed.success ? {} : zodIssuesToFields(parsed.error.issues);
}

describe("slide schemas", () => {
  it("accepts info, MCQ, and Q&A slides", () => {
    const qa = {
      slideId: "s3",
      order: 2,
      type: "qa",
      content: { anonymous: true, publicQuestions: true, allowUpvotes: true },
    };
    for (const slide of [info(), mcq(), qa])
      expect(pulseSlideSchema.safeParse(slide).success).toBe(true);
    expect(hasUnsupportedSlides([info(), mcq(), qa])).toBe(false);
    expect(
      hasUnsupportedSlides([
        info(),
        { slideId: "s4", order: 3, type: "video", content: {} },
      ]),
    ).toBe(true);
  });

  it("validates info and MCQ markdown against the safe-markdown policy", () => {
    expect(
      pulseSlideSchema.safeParse(
        info({ markdown: "[bad](javascript:alert(1))" }),
      ).success,
    ).toBe(false);
    expect(
      pulseSlideSchema.safeParse(
        info({ markdown: "![bad](data:text/html,hi)" }),
      ).success,
    ).toBe(false);
    expect(
      pulseSlideSchema.safeParse(mcq({ text: "[bad](file:///etc/passwd)" }))
        .success,
    ).toBe(false);
  });

  it("rejects unknown types, extra fields and blank content", () => {
    expect(
      pulseSlideSchema.safeParse({ ...info(), type: "video" }).success,
    ).toBe(false);
    expect(pulseSlideSchema.safeParse({ ...info(), title: "x" }).success).toBe(
      false,
    );
    expect(pulseSlideSchema.safeParse(info({ markdown: "  " })).success).toBe(
      false,
    );
    expect(pulseSlideSchema.safeParse(info({ extra: 1 })).success).toBe(false);
  });

  it("validates MCQ options and index-based correct answers", () => {
    const ok = (content: object) =>
      pulseSlideSchema.safeParse(mcq(content)).success;
    expect(ok({ options: ["only"], correctOptions: [0] })).toBe(false);
    expect(ok({ options: ["a", ""] })).toBe(false);
    expect(ok({ correctOptions: [] })).toBe(false);
    expect(ok({ correctOptions: [2] })).toBe(false);
    expect(ok({ correctOptions: [-1] })).toBe(false);
    expect(ok({ correctOptions: [0, 1] })).toBe(false);
    expect(ok({ correctOptions: [0, 1], multipleAnswers: true })).toBe(true);
    expect(ok({ correctOptions: [1, 1], multipleAnswers: true })).toBe(false);
    expect(ok({ points: 0 })).toBe(false);
    expect(ok({ points: 1.5 })).toBe(false);
  });

  it("makes polls answerless and forbids scoring overrides on polls", () => {
    expect(
      pulseSlideSchema.safeParse(mcq({ poll: true, correctOptions: [] }))
        .success,
    ).toBe(true);
    expect(pulseSlideSchema.safeParse(mcq({ poll: true })).success).toBe(false);
    expect(
      pulseSlideSchema.safeParse(
        mcq({ poll: true, correctOptions: [], scoringMode: "time_based" }),
      ).success,
    ).toBe(false);
  });
});

describe("deck validation", () => {
  it("accepts a complete deck", () => {
    expect(fields(deck())).toEqual({});
  });

  it("rejects an empty deck and duplicate slide IDs with field paths", () => {
    expect(fields(deck({ slides: [] }))).toHaveProperty("slides");
    expect(
      fields(deck({ slides: [info(), info({}, { order: 1 })] })),
    ).toHaveProperty(["slides.1.slideId"]);
  });

  it("reports nested slide errors by path", () => {
    expect(
      fields(deck({ slides: [mcq({ correctOptions: [] })] })),
    ).toHaveProperty(["slides.0.content.correctOptions"]);
    expect(
      fields(
        deck({ slides: [mcq({ options: ["", "y"], correctOptions: [1] })] }),
      ),
    ).toHaveProperty(["slides.0.content.options.0"]);
  });

  it("checks delivery and navigation compatibility", () => {
    const config = defaultPulseConfig();
    expect(
      fields(deck({ delivery: { ...config.delivery, navigation: "free" } })),
    ).toHaveProperty(["delivery.navigation"]);
    const paced = deck({
      delivery: {
        ...config.delivery,
        mode: "participant-paced",
        navigation: "free",
        displayMode: "answer-controller",
      },
      settings: {
        ...config.settings,
        timer: { ...config.settings.timer, perQuestionEnabled: false },
      },
    });
    expect(fields(paced)).toEqual({
      "delivery.displayMode": expect.any(Array),
    });
  });

  it("checks timer compatibility with the delivery mode", () => {
    const config = defaultPulseConfig();
    const timed = [mcq({ timerSeconds: 30 })];
    expect(fields(deck({ slides: timed }))).toEqual({});
    expect(fields(deck({ slides: [mcq({ timerSeconds: 4 })] }))).toHaveProperty(
      ["slides.0.content.timerSeconds"],
    );
    const short = {
      ...config.settings,
      timer: { ...config.settings.timer, overallDurationSeconds: 60 },
    };
    expect(
      fields(deck({ slides: [mcq({ timerSeconds: 90 })], settings: short })),
    ).toHaveProperty(["slides.0.content.timerSeconds"]);
    const off = {
      ...config.settings,
      timer: { ...config.settings.timer, perQuestionEnabled: false },
    };
    expect(fields(deck({ slides: timed, settings: off }))).toHaveProperty([
      "slides.0.content.timerSeconds",
    ]);
    const participantPaced = { ...config.delivery, mode: "participant-paced" };
    expect(
      fields(deck({ slides: timed, delivery: participantPaced })),
    ).toHaveProperty(["settings.timer.perQuestionEnabled"]);
    expect(
      fields(
        deck({ slides: timed, delivery: participantPaced, settings: off }),
      ),
    ).toHaveProperty(["slides.0.content.timerSeconds"]);
  });

  it("checks registration", () => {
    const { registration } = defaultPulseConfig();
    expect(
      fields(deck({ registration: { ...registration, allowGuests: true } })),
    ).toHaveProperty(["registration.allowGuests"]);
    expect(
      fields(deck({ registration: { ...registration, maxParticipants: 0 } })),
    ).toHaveProperty(["registration.maxParticipants"]);
    expect(
      fields(deck({ registration: { ...registration, maxParticipants: 501 } })),
    ).toHaveProperty(["registration.maxParticipants"]);
    expect(
      fields(deck({ registration: { ...registration, maxParticipants: 500 } })),
    ).toEqual({});
  });

  it("requires showAfterQuestions to name slides of the deck", () => {
    const { settings } = defaultPulseConfig();
    const withList = (showAfterQuestions: string[]) =>
      deck({
        settings: {
          ...settings,
          leaderboard: { ...settings.leaderboard, showAfterQuestions },
        },
      });
    expect(fields(withList(["s2"]))).toEqual({});
    expect(fields(withList(["gone"]))).toHaveProperty([
      "settings.leaderboard.showAfterQuestions.0",
    ]);
  });

  it("rejects unknown top-level and nested config fields", () => {
    expect(pulseDeckSchema.safeParse({ ...deck(), ownerId: "x" }).success).toBe(
      false,
    );
    expect(
      fields(
        deck({ delivery: { ...defaultPulseConfig().delivery, extra: 1 } }),
      ),
    ).not.toEqual({});
  });
});

describe("scoring settings", () => {
  const withScoring = (mode: string, over: Record<string, unknown> = {}) => {
    const { settings, ...rest } = defaultPulseConfig();
    return deck({
      ...rest,
      settings: { ...settings, scoring: { mode } },
      ...over,
    });
  };
  const timed = (content: object = {}) => mcq({ timerSeconds: 30, ...content });
  const participantPaced = () => {
    const config = defaultPulseConfig();
    return {
      delivery: { ...config.delivery, mode: "participant-paced" },
      settings: {
        ...config.settings,
        timer: { ...config.settings.timer, perQuestionEnabled: false },
        scoring: { mode: "time_based" },
      },
    };
  };

  it("defaults to full scoring, including for stored settings that predate it", () => {
    expect(defaultPulseConfig().settings.scoring).toEqual({ mode: "full" });
    const { scoring: _scoring, ...legacy } = defaultPulseConfig().settings;
    expect(readStoredConfig({ settings: legacy }).settings.scoring).toEqual({
      mode: "full",
    });
  });

  it("accepts only full and time_based", () => {
    expect(fields(withScoring("full"))).toEqual({});
    expect(fields(withScoring("speed_sensitive"))).toHaveProperty([
      "settings.scoring.mode",
    ]);
    expect(fields(withScoring(""))).toHaveProperty(["settings.scoring.mode"]);
  });

  it("rejects unknown fields in the scoring block", () => {
    const { settings, ...rest } = defaultPulseConfig();
    expect(
      fields(
        deck({
          ...rest,
          settings: { ...settings, scoring: { mode: "full", unknown: 5 } },
        }),
      ),
    ).not.toEqual({});
  });

  it("caps a question at 100 points", () => {
    expect(pulseSlideSchema.safeParse(mcq({ points: 100 })).success).toBe(true);
    expect(pulseSlideSchema.safeParse(mcq({ points: 101 })).success).toBe(
      false,
    );
  });

  it("time-based, host-paced: every scored question needs its own timer", () => {
    expect(
      fields(withScoring("time_based", { slides: [info(), timed()] })),
    ).toEqual({});
    expect(
      fields(withScoring("time_based", { slides: [info(), mcq()] })),
    ).toHaveProperty(["slides.1.content.timerSeconds"]);
  });

  it("time-based does not require a timer on polls or info slides", () => {
    const poll = timed({ poll: true, correctOptions: [], timerSeconds: null });
    expect(
      fields(withScoring("time_based", { slides: [info(), poll] })),
    ).toEqual({});
  });

  it("time-based, host-paced: needs per-question timers switched on", () => {
    const { settings, ...rest } = defaultPulseConfig();
    const off = {
      ...settings,
      timer: { ...settings.timer, perQuestionEnabled: false },
      scoring: { mode: "time_based" },
    };
    expect(
      fields(deck({ ...rest, settings: off, slides: [info()] })),
    ).toHaveProperty(["settings.scoring.mode"]);
  });

  it("time-based scoring is host-paced only", () => {
    expect(
      fields(deck({ ...participantPaced(), slides: [info(), mcq()] })),
    ).toEqual({
      "settings.scoring.mode": [expect.stringContaining("host-paced")],
    });
  });

  it("supports per-slide scoring overrides", () => {
    // Slide overrides to `full` inside a `time_based` quiz: no per-question timer required.
    expect(
      fields(
        withScoring("time_based", {
          slides: [info(), mcq({ scoringMode: "full" })],
        }),
      ),
    ).toEqual({});
    // Slide overrides to `time_based` inside a `full` quiz: requires a timer under host-paced mode.
    expect(
      fields(
        withScoring("full", {
          slides: [info(), mcq({ scoringMode: "time_based" })],
        }),
      ),
    ).toHaveProperty(["slides.1.content.timerSeconds"]);
    expect(
      fields(
        withScoring("full", {
          slides: [info(), timed({ scoringMode: "time_based" })],
        }),
      ),
    ).toEqual({});
    // Slide overrides to `time_based` with perQuestionEnabled off -> flags scoringMode.
    const { settings, ...rest } = defaultPulseConfig();
    const noPerQ = {
      ...settings,
      timer: { ...settings.timer, perQuestionEnabled: false },
    };
    expect(
      fields(
        deck({
          ...rest,
          settings: noPerQ,
          slides: [mcq({ scoringMode: "time_based" })],
        }),
      ),
    ).toHaveProperty(["slides.0.content.scoringMode"]);
  });

  it("full scoring needs no timers at all", () => {
    const { settings, ...rest } = defaultPulseConfig();
    const off = {
      ...settings,
      timer: {
        ...settings.timer,
        perQuestionEnabled: false,
        overallEnabled: false,
      },
    };
    expect(fields(deck({ ...rest, settings: off }))).toEqual({});
  });
});

describe("editable statuses", () => {
  it("allows only draft and scheduled", () => {
    expect(PULSE_QUIZ_STATUSES.filter(isPulseQuizEditable)).toEqual([
      "draft",
      "scheduled",
    ]);
  });
});

describe("stored slides", () => {
  it("reads the design-doc example slides unchanged", () => {
    const stored = [
      {
        slideId: "s1",
        order: 0,
        type: "info",
        content: { markdown: "# Welcome to the Quiz" },
      },
      {
        slideId: "s2",
        order: 1,
        type: "mcq",
        content: {
          text: "What is 2 + 2?",
          options: ["2", "3", "4", "5"],
          correctOptions: [2],
          multipleAnswers: false,
          poll: false,
          points: 100,
        },
      },
      {
        slideId: "s3",
        order: 2,
        type: "qa",
        content: { anonymous: true, publicQuestions: true, allowUpvotes: true },
      },
    ];
    const slides = readStoredSlides(stored);
    expect(slides[1]).toEqual({
      ...stored[1],
      content: { ...stored[1].content, timerSeconds: null },
    });
    expect(slides[2]).toEqual(stored[2]);
    expect(fields({ slides, ...defaultPulseConfig() })).toEqual({});
  });

  it("tolerates Phase 1 placeholders with empty content and out-of-order slides", () => {
    const slides = readStoredSlides([
      { slideId: "b", order: 5, type: "mcq", content: {} },
      { slideId: "a", order: 1, type: "info" },
      { slideId: "c", order: 9, type: "qa", content: {} },
    ]);
    expect(slides.map((s) => [s.slideId, s.order])).toEqual([
      ["a", 0],
      ["b", 1],
      ["c", 2],
    ]);
    expect(slides[0]).toMatchObject({ content: { markdown: "" } });
    expect(slides[2]).toMatchObject({
      type: "qa",
      content: { anonymous: true, publicQuestions: true, allowUpvotes: true },
    });
    expect(readStoredSlides(null)).toEqual([]);
  });
});

describe("order normalization", () => {
  it("renumbers 0..n-1 keeping relative order", () => {
    const slides = [
      { slideId: "c", order: 9 },
      { slideId: "a", order: 2 },
      { slideId: "b", order: 2 },
    ] as PulseSlide[];
    expect(
      normalizeSlideOrder(slides).map((s) => [s.slideId, s.order]),
    ).toEqual([
      ["a", 0],
      ["b", 1],
      ["c", 2],
    ]);
  });

  it("sorts and renumbers raw client slides, leaving malformed entries for validation", () => {
    const raw = normalizeRawSlides([
      { slideId: "b", order: 7 },
      { slideId: "a", order: 1 },
    ]);
    expect(raw).toEqual([
      { slideId: "a", order: 0 },
      { slideId: "b", order: 1 },
    ]);
    expect(normalizeRawSlides(["junk"])).toEqual(["junk"]);
  });
});

/* ---------- Authoritative configuration rules ---------- */

type Config = ReturnType<typeof defaultPulseConfig>;
/** A deck with some configuration sections patched (shallow per section, per settings group). */
function configured(patch: {
  delivery?: Partial<Config["delivery"]>;
  registration?: Partial<Config["registration"]>;
  settings?: {
    [K in keyof Config["settings"]]?: Partial<Config["settings"][K]>;
  };
  slides?: unknown[];
}) {
  const base = defaultPulseConfig();
  const settings = { ...base.settings } as Record<string, unknown>;
  for (const [group, value] of Object.entries(patch.settings ?? {}))
    settings[group] = {
      ...(base.settings as Record<string, object>)[group],
      ...value,
    };
  return {
    slides: patch.slides ?? [info(), mcq()],
    delivery: { ...base.delivery, ...patch.delivery },
    registration: { ...base.registration, ...patch.registration },
    settings,
  };
}
const participantPaced = { mode: "participant-paced" as const };
const noQuestionTimers = { timer: { perQuestionEnabled: false } };
function completeFields(input: unknown) {
  const parsed = pulseCompleteDeckSchema.safeParse(input);
  return parsed.success ? {} : zodIssuesToFields(parsed.error.issues);
}

describe("optional scoring rules", () => {
  it("reads missing points from the quiz while preserving explicit overrides", () => {
    const slide = mcq({ points: undefined });
    expect(readStoredSlides([slide])[0].content).toMatchObject({ points: 100 });
    expect(readStoredSlides([slide], 45)[0].content).toMatchObject({
      points: 45,
    });
    expect(
      readStoredSlides([mcq({ points: 20 })], 45)[0].content,
    ).toMatchObject({ points: 20 });
  });

  it("preserves explicit zero and false overrides", () => {
    const rules = { penalty: 0, partialCredit: false, minimumSpeedFactor: 0 };
    const slide = mcq(rules);
    expect(pulseSlideSchema.parse(slide)).toEqual(slide);
    expect(readStoredSlides([slide])[0].content).toEqual(slide.content);
  });

  it.each([
    { penalty: -1 },
    { penalty: 0.5 },
    { partialCredit: 1 },
    { minimumSpeedFactor: 1.01 },
    { minimumSpeedFactor: 0.12345 },
  ])("rejects invalid overrides %o", (rules) => {
    expect(pulseSlideSchema.safeParse(mcq(rules)).success).toBe(false);
    expect(
      pulseDeckSchema.shape.settings.safeParse({ scoring: rules }).success,
    ).toBe(false);
  });
});

describe("timer limits", () => {
  it("caps question and overall timers", () => {
    expect(fields(deck({ slides: [mcq({ timerSeconds: 3600 })] }))).toEqual({});
    expect(
      fields(deck({ slides: [mcq({ timerSeconds: 3601 })] })),
    ).toHaveProperty(["slides.0.content.timerSeconds"]);
    expect(
      fields(
        configured({ settings: { timer: { overallDurationSeconds: 86_400 } } }),
      ),
    ).toEqual({});
    expect(
      fields(
        configured({ settings: { timer: { overallDurationSeconds: 86_401 } } }),
      ),
    ).toHaveProperty(["settings.timer.overallDurationSeconds"]);
  });

  it("requires the overall timer in participant-paced mode", () => {
    expect(
      fields(
        configured({ delivery: participantPaced, settings: noQuestionTimers }),
      ),
    ).toEqual({});
    expect(
      fields(
        configured({
          delivery: participantPaced,
          settings: {
            timer: { perQuestionEnabled: false, overallEnabled: false },
          },
        }),
      ),
    ).toEqual({ "settings.timer.overallEnabled": [expect.any(String)] });
  });

  it("keeps the overall timer optional when host-paced", () => {
    expect(
      fields(configured({ settings: { timer: { overallEnabled: false } } })),
    ).toEqual({});
  });
});

describe("registration", () => {
  it("rejects turning off IITG accounts while guests are unavailable", () => {
    expect(
      fields(configured({ registration: { allowIITGAccounts: false } })),
    ).toEqual({
      "registration.allowIITGAccounts": [
        expect.stringContaining("nobody could join"),
      ],
    });
  });
});

describe("randomization", () => {
  it("needs a choice when switched on", () => {
    expect(
      fields(configured({ settings: { randomization: { enabled: true } } })),
    ).toEqual({ "settings.randomization.enabled": [expect.any(String)] });
    expect(
      fields(
        configured({
          settings: {
            randomization: { enabled: true, randomizeOptions: true },
          },
        }),
      ),
    ).toEqual({});
  });

  it("rejects choices while switched off", () => {
    expect(
      fields(
        configured({
          settings: {
            randomization: { randomizeQuestions: true, randomizeOptions: true },
          },
        }),
      ),
    ).toEqual({
      "settings.randomization.randomizeQuestions": [expect.any(String)],
      "settings.randomization.randomizeOptions": [expect.any(String)],
    });
  });

  it("works in both delivery modes, including with the answer controller (one shuffle per room)", () => {
    const shuffle = {
      randomization: {
        enabled: true,
        randomizeQuestions: true,
        randomizeOptions: true,
      },
    };
    expect(
      fields(
        configured({
          delivery: { displayMode: "answer-controller" },
          settings: shuffle,
        }),
      ),
    ).toEqual({});
    expect(
      fields(
        configured({
          delivery: participantPaced,
          settings: { ...shuffle, ...noQuestionTimers },
        }),
      ),
    ).toEqual({});
  });
});

describe("leaderboard", () => {
  it("needs at least one trigger when switched on", () => {
    expect(
      fields(
        configured({
          settings: { leaderboard: { showManually: false, showAtEnd: false } },
        }),
      ),
    ).toEqual({ "settings.leaderboard.enabled": [expect.any(String)] });
    expect(
      fields(
        configured({
          settings: {
            leaderboard: {
              showManually: false,
              showAtEnd: false,
              showAfterQuestions: ["s2"],
            },
          },
        }),
      ),
    ).toEqual({});
  });

  it("rejects triggers while switched off", () => {
    expect(
      fields(
        configured({
          settings: {
            leaderboard: { enabled: false, showAfterQuestions: ["s2"] },
          },
        }),
      ),
    ).toEqual({
      "settings.leaderboard.showManually": [expect.any(String)],
      "settings.leaderboard.showAtEnd": [expect.any(String)],
      "settings.leaderboard.showAfterQuestions": [expect.any(String)],
    });
    expect(
      fields(
        configured({
          settings: {
            leaderboard: {
              enabled: false,
              showManually: false,
              showAtEnd: false,
            },
          },
        }),
      ),
    ).toEqual({});
  });

  it("shows after scored questions only", () => {
    const after = (ids: string[], slides?: unknown[]) =>
      configured({
        slides,
        settings: { leaderboard: { showAfterQuestions: ids } },
      });
    expect(fields(after(["s1"]))).toEqual({
      "settings.leaderboard.showAfterQuestions.0": [
        expect.stringContaining("scored question"),
      ],
    });
    const poll = mcq({ poll: true, correctOptions: [] }, { slideId: "p" });
    expect(fields(after(["p"], [info(), poll]))).toHaveProperty([
      "settings.leaderboard.showAfterQuestions.0",
    ]);
    expect(fields(after(["s2", "s2"]))).toEqual({
      "settings.leaderboard.showAfterQuestions.1": [
        expect.stringContaining("already listed"),
      ],
    });
  });

  it("can't show after a question in participant-paced mode", () => {
    expect(
      fields(
        configured({
          delivery: participantPaced,
          settings: {
            ...noQuestionTimers,
            leaderboard: { showAfterQuestions: ["s2"] },
          },
        }),
      ),
    ).toEqual({
      "settings.leaderboard.showAfterQuestions": [
        expect.stringContaining("host-paced"),
      ],
    });
  });
});

describe("complete deck (required before scheduling)", () => {
  const scoredOff = {
    leaderboard: { enabled: false, showManually: false, showAtEnd: false },
  };

  it("accepts the default configuration with a scored question", () => {
    expect(completeFields(deck())).toEqual({});
  });

  it("needs at least one question", () => {
    const infoOnly = configured({ slides: [info()], settings: scoredOff });
    expect(fields(infoOnly)).toEqual({});
    expect(completeFields(infoOnly)).toEqual({
      slides: [expect.stringContaining("at least one question")],
    });
  });

  it("rejects ranking and answer reveals when nothing is scored", () => {
    const pollOnly = configured({
      slides: [mcq({ poll: true, correctOptions: [] })],
      settings: {
        reveal: {
          showCorrectAnswer: true,
          showAnswerReview: true,
          showParticipantScore: true,
        },
      },
    });
    expect(fields(pollOnly)).toEqual({});
    expect(Object.keys(completeFields(pollOnly)).sort()).toEqual([
      "settings.leaderboard.enabled",
      "settings.reveal.showAnswerReview",
      "settings.reveal.showCorrectAnswer",
      "settings.reveal.showParticipantScore",
    ]);
    const quietPoll = configured({
      slides: [mcq({ poll: true, correctOptions: [] })],
      settings: scoredOff,
    });
    expect(completeFields(quietPoll)).toEqual({});
  });

  it("needs two questions to shuffle questions", () => {
    const shuffled = configured({
      settings: { randomization: { enabled: true, randomizeQuestions: true } },
    });
    expect(completeFields(shuffled)).toEqual({
      "settings.randomization.randomizeQuestions": [expect.any(String)],
    });
    expect(
      completeFields({
        ...shuffled,
        slides: [info(), mcq(), mcq({}, { slideId: "s3", order: 2 })],
      }),
    ).toEqual({});
  });

  it("still applies every draft rule", () => {
    expect(
      completeFields(deck({ slides: [mcq({ correctOptions: [] })] })),
    ).toHaveProperty(["slides.0.content.correctOptions"]);
  });

  it("is required for every save once the quiz is scheduled", () => {
    expect(pulseDeckSchemaForStatus("draft")).toBe(pulseDeckSchema);
    expect(pulseDeckSchemaForStatus("scheduled")).toBe(pulseCompleteDeckSchema);
  });
});
