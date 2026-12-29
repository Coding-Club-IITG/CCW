import { z } from "zod";

import {
  PULSE_DECK_LIMITS as LIMITS,
  PULSE_DEFAULT_ALLOW_LATE_JOIN,
  PULSE_DEFAULT_MAX_PARTICIPANTS,
  PULSE_DEFAULT_MCQ_POINTS,
  PULSE_DEFAULT_SCORING_MODE,
  PULSE_DELIVERY_MODES,
  PULSE_DISPLAY_MODES,
  PULSE_NAVIGATION_MODES,
  PULSE_SCORING_MODES,
  PULSE_SLIDE_TYPES,
  type PulseQuizStatus,
} from "@/lib/pulse/constants";

import { validatePulseMarkdown } from "@/lib/pulse/markdownPolicy";
import { pulseRegistrationFieldsSchema } from "@/lib/pulse/registrationSchemas";

const text = (label: string) =>
  z.string().trim().min(1, `${label} is required.`);

/* ---------- Slides ---------- */
// Shape follows the design doc: { slideId, order, type, content }. MCQ options are
// plain strings and correct answers are indexes into them.

const slideBase = {
  slideId: z.string().min(1, "Slide ID is required."),
  order: z.number().int().min(0),
};

export const pulseInfoSlideSchema = z.strictObject({
  ...slideBase,
  type: z.literal("info"),
  content: z
    .strictObject({
      markdown: z.string(),
    })
    .superRefine((content, ctx) => {
      for (const message of validatePulseMarkdown(content.markdown)) {
        ctx.addIssue({ code: "custom", path: ["markdown"], message });
      }
    }),
});

const points = z.number().int().min(1).max(LIMITS.maxQuestionPoints);
const scoringOptions = {
  penalty: z
    .number()
    .int()
    .nonnegative()
    .max(Number.MAX_SAFE_INTEGER / 100)
    .optional(),
  partialCredit: z.boolean().optional(),
  minimumSpeedFactor: z
    .number()
    .min(0)
    .max(1)
    .refine(
      (value) => Math.round(value * 10_000) / 10_000 === value,
      "Use at most four decimal places.",
    )
    .optional(),
};

export const pulseMcqContentSchema = z
  .strictObject({
    text: text("Question"),
    options: z
      .array(text("Option"))
      .min(LIMITS.minOptions, `Add at least ${LIMITS.minOptions} options.`),
    correctOptions: z.array(z.number().int()),
    multipleAnswers: z.boolean().default(false),
    poll: z.boolean().default(false),
    points: points.optional(),
    ...scoringOptions,
    /** Optional per-question scoring mode override (null/omitted inherits quiz default). */
    scoringMode: z.enum(PULSE_SCORING_MODES).nullable().optional(),
    /** Only meaningful in host-paced mode (checked at deck level). */
    timerSeconds: z
      .number()
      .int()
      .min(
        LIMITS.minQuestionSeconds,
        `Timer must be at least ${LIMITS.minQuestionSeconds} seconds.`,
      )
      .max(
        LIMITS.maxQuestionSeconds,
        `Timer can be at most ${LIMITS.maxQuestionSeconds} seconds.`,
      )
      .nullable()
      .default(null),
  })
  .superRefine((content, ctx) => {
    const issue = (path: (string | number)[], message: string) =>
      ctx.addIssue({ code: "custom", path, message });
    for (const message of validatePulseMarkdown(content.text, {
      allowEmpty: true,
    })) {
      issue(["text"], message);
    }
    const correct = content.correctOptions;
    correct.forEach((option, index) => {
      if (option < 0 || option >= content.options.length)
        issue(
          ["correctOptions", index],
          "Correct answer must be one of the options.",
        );
      else if (correct.indexOf(option) !== index)
        issue(["correctOptions", index], "Correct answers must not repeat.");
    });
    if (content.poll) {
      if (correct.length)
        issue(["correctOptions"], "A poll has no correct answer.");
      if (
        content.scoringMode ||
        content.penalty !== undefined ||
        content.partialCredit !== undefined ||
        content.minimumSpeedFactor !== undefined
      )
        issue(
          ["scoringMode"],
          "A poll is not scored and cannot use a scoring override.",
        );
    } else if (!correct.length) {
      issue(["correctOptions"], "Choose the correct answer.");
    } else if (!content.multipleAnswers && correct.length > 1) {
      issue(
        ["correctOptions"],
        "Choose a single correct answer or allow multiple answers.",
      );
    }
  });

export const pulseMcqSlideSchema = z.strictObject({
  ...slideBase,
  type: z.literal("mcq"),
  content: pulseMcqContentSchema,
});

export const pulseQaContentSchema = z.strictObject({
  anonymous: z.boolean().default(true),
  publicQuestions: z.boolean().default(true),
  allowUpvotes: z.boolean().default(true),
});

export const pulseQaSlideSchema = z.strictObject({
  ...slideBase,
  type: z.literal("qa"),
  content: pulseQaContentSchema,
});

export const pulseSlideSchema = z.discriminatedUnion("type", [
  pulseInfoSlideSchema,
  pulseMcqSlideSchema,
  pulseQaSlideSchema,
]);

export type PulseSlide = z.output<typeof pulseSlideSchema>;

/* ---------- Quiz configuration (kept separate from slide content) ---------- */

export const pulseDeliverySchema = z.strictObject({
  mode: z.enum(PULSE_DELIVERY_MODES).default("host-paced"),
  navigation: z.enum(PULSE_NAVIGATION_MODES).default("sequential"),
  displayMode: z.enum(PULSE_DISPLAY_MODES).default("full-prompt"),
});

export const pulseRegistrationSchema = z.strictObject({
  allowIITGAccounts: z.boolean().default(true),
  allowGuests: z.boolean().default(false),
  maxParticipants: z
    .number()
    .int()
    .min(1, "Capacity must be at least 1.")
    .max(
      LIMITS.maxParticipants,
      `Capacity can be at most ${LIMITS.maxParticipants}.`,
    )
    .default(PULSE_DEFAULT_MAX_PARTICIPANTS),
  allowLateJoin: z.boolean().default(PULSE_DEFAULT_ALLOW_LATE_JOIN),
  fields: pulseRegistrationFieldsSchema.default([]),
});

export const pulseSettingsSchema = z.strictObject({
  timer: z
    .strictObject({
      overallEnabled: z.boolean().default(true),
      overallDurationSeconds: z
        .number()
        .int()
        .min(1, "Duration must be at least 1 second.")
        .max(
          LIMITS.maxOverallSeconds,
          `Duration can be at most ${LIMITS.maxOverallSeconds} seconds.`,
        )
        .default(3600),
      perQuestionEnabled: z.boolean().default(true),
    })
    .prefault({}),
  scoring: z
    .strictObject({
      mode: z.enum(PULSE_SCORING_MODES).default(PULSE_DEFAULT_SCORING_MODE),
      defaultPoints: points.optional(),
      ...scoringOptions,
      scoreFloor: z
        .number()
        .int()
        .min(-Number.MAX_SAFE_INTEGER / 100)
        .max(Number.MAX_SAFE_INTEGER / 100)
        .optional(),
    })
    .prefault({}),
  reveal: z
    .strictObject({
      showCorrectAnswer: z.boolean().default(false),
      showParticipantScore: z.boolean().default(false),
      showAnswerReview: z.boolean().default(false),
    })
    .prefault({}),
  // Host-paced: one shuffle for the whole room (everyone, including a shared screen, sees
  // the same order). Participant-paced: a separate shuffle for each participant.
  randomization: z
    .strictObject({
      enabled: z.boolean().default(false),
      randomizeQuestions: z.boolean().default(false),
      randomizeOptions: z.boolean().default(false),
    })
    .prefault({}),
  leaderboard: z
    .strictObject({
      enabled: z.boolean().default(true),
      showAfterQuestions: z.array(z.string()).default([]),
      showManually: z.boolean().default(true),
      showAtEnd: z.boolean().default(true),
    })
    .prefault({}),
});

export type PulseDelivery = z.output<typeof pulseDeliverySchema>;
export type PulseRegistration = z.output<typeof pulseRegistrationSchema>;
export type PulseSettings = z.output<typeof pulseSettingsSchema>;

export function defaultPulseConfig() {
  return {
    delivery: pulseDeliverySchema.parse({}),
    registration: pulseRegistrationSchema.parse({}),
    settings: pulseSettingsSchema.parse({}),
  };
}

/* ---------- Whole-deck validation (authoritative on the server) ---------- */

type ConfigIssue = (path: (string | number)[], message: string) => void;

/** Rules that only involve the quiz configuration (shared by deck saves, config copy and the model). */
export function checkConfig(
  config: {
    delivery: PulseDelivery;
    registration: PulseRegistration;
    settings: PulseSettings;
  },
  issue: ConfigIssue,
) {
  const { delivery, registration, settings } = config;
  const { timer, scoring, randomization, leaderboard } = settings;
  const hostPaced = delivery.mode === "host-paced";

  /* Delivery: host-paced navigation is implicitly sequential; the controller needs a shared screen. */
  if (hostPaced && delivery.navigation === "free")
    issue(
      ["delivery", "navigation"],
      "Free navigation needs participant-paced delivery.",
    );
  if (!hostPaced && delivery.displayMode === "answer-controller")
    issue(
      ["delivery", "displayMode"],
      "The answer controller needs host-paced delivery.",
    );

  /* Registration. Guest participation is deferred (CONTEXT.md), so IITG accounts are the only way in. */
  if (registration.allowGuests)
    issue(
      ["registration", "allowGuests"],
      "Guest participation isn't available yet.",
    );
  else if (!registration.allowIITGAccounts)
    issue(
      ["registration", "allowIITGAccounts"],
      "Allow IITG accounts: guests can't join yet, so nobody could join this quiz.",
    );

  /* Timers. Participant-paced quizzes run on one shared overall timer and nothing else. */
  if (!hostPaced && timer.perQuestionEnabled)
    issue(
      ["settings", "timer", "perQuestionEnabled"],
      "Per-question timers are only supported in host-paced mode.",
    );
  if (!hostPaced && !timer.overallEnabled)
    issue(
      ["settings", "timer", "overallEnabled"],
      "Participant-paced quizzes need the overall timer; it is the only timer they use.",
    );

  /* Scoring. Time-based scoring measures each answer against its question's own timer. */
  if (scoring.mode === "time_based") {
    if (!hostPaced)
      issue(
        ["settings", "scoring", "mode"],
        "Time-based scoring is only available in host-paced quizzes. Use full scoring here.",
      );
    else if (!timer.perQuestionEnabled)
      issue(
        ["settings", "scoring", "mode"],
        "Time-based scoring needs per-question timers. Turn them on or use full scoring.",
      );
  }

  /* Randomization: the switch and its choices must agree. */
  if (randomization.enabled) {
    if (!randomization.randomizeQuestions && !randomization.randomizeOptions)
      issue(
        ["settings", "randomization", "enabled"],
        "Choose what to randomize (questions, options or both), or turn randomization off.",
      );
  } else {
    if (randomization.randomizeQuestions)
      issue(
        ["settings", "randomization", "randomizeQuestions"],
        "Turn randomization on to shuffle questions, or untick this.",
      );
    if (randomization.randomizeOptions)
      issue(
        ["settings", "randomization", "randomizeOptions"],
        "Turn randomization on to shuffle options, or untick this.",
      );
  }

  /* Leaderboard: the switch and its triggers must agree. */
  const afterQuestions = leaderboard.showAfterQuestions;
  if (leaderboard.enabled) {
    if (
      !leaderboard.showManually &&
      !leaderboard.showAtEnd &&
      afterQuestions.length === 0
    )
      issue(
        ["settings", "leaderboard", "enabled"],
        "Choose when the leaderboard appears (after questions, manually or at the end), or turn it off.",
      );
  } else {
    if (leaderboard.showManually)
      issue(
        ["settings", "leaderboard", "showManually"],
        "The leaderboard is off. Turn it on or untick this.",
      );
    if (leaderboard.showAtEnd)
      issue(
        ["settings", "leaderboard", "showAtEnd"],
        "The leaderboard is off. Turn it on or untick this.",
      );
    if (afterQuestions.length)
      issue(
        ["settings", "leaderboard", "showAfterQuestions"],
        "The leaderboard is off. Turn it on or clear these questions.",
      );
  }
  if (afterQuestions.length && !hostPaced)
    issue(
      ["settings", "leaderboard", "showAfterQuestions"],
      "Showing the leaderboard after a question needs host-paced delivery; participants reach questions at different times.",
    );
  afterQuestions.forEach((slideId, index) => {
    if (afterQuestions.indexOf(slideId) !== index)
      issue(
        ["settings", "leaderboard", "showAfterQuestions", index],
        "This question is already listed.",
      );
  });
}

export const pulseConfigSchema = z
  .strictObject({
    delivery: pulseDeliverySchema,
    registration: pulseRegistrationSchema,
    settings: pulseSettingsSchema,
  })
  .superRefine((config, ctx) =>
    checkConfig(config, (path, message) =>
      ctx.addIssue({ code: "custom", path, message }),
    ),
  );

export const pulseDeckSchema = z
  .strictObject({
    slides: z
      .array(pulseSlideSchema)
      .min(1, "Add at least one slide before saving."),
    delivery: pulseDeliverySchema,
    registration: pulseRegistrationSchema,
    settings: pulseSettingsSchema,
  })
  .superRefine((deck, ctx) => {
    const issue: ConfigIssue = (path, message) =>
      ctx.addIssue({ code: "custom", path, message });
    const { delivery, settings, slides } = deck;
    checkConfig(deck, issue);
    const hostPaced = delivery.mode === "host-paced";
    const { timer } = settings;

    const slideIds = slides.map((slide) => slide.slideId);
    slides.forEach((slide, index) => {
      if (slideIds.indexOf(slide.slideId) !== index)
        issue(["slides", index, "slideId"], "Slide IDs must be unique.");
    });

    slides.forEach((slide, index) => {
      if (slide.type !== "mcq" || slide.content.timerSeconds === null) return;
      const path = ["slides", index, "content", "timerSeconds"];
      if (!hostPaced) issue(path, "Question timers need host-paced delivery.");
      else if (!timer.perQuestionEnabled)
        issue(path, "Turn on per-question timers in the quiz settings first.");
      else if (
        timer.overallEnabled &&
        slide.content.timerSeconds > timer.overallDurationSeconds
      )
        issue(path, "A question timer can't be longer than the overall timer.");
    });

    // Time-based scoring measures each scored question against its own timer when
    // host-paced, so every non-poll question using time-based scoring needs one.
    slides.forEach((slide, index) => {
      if (slide.type !== "mcq" || slide.content.poll) return;
      const effectiveScoring =
        slide.content.scoringMode ?? settings.scoring.mode;
      if (effectiveScoring !== "time_based") return;
      if (hostPaced) {
        if (
          !timer.perQuestionEnabled &&
          slide.content.scoringMode === "time_based"
        ) {
          issue(
            ["slides", index, "content", "scoringMode"],
            "Time-based scoring needs per-question timers.",
          );
        }
        if (slide.content.timerSeconds === null) {
          issue(
            ["slides", index, "content", "timerSeconds"],
            "Set a timer: time-based scoring needs one on every scored question.",
          );
        }
      } else if (
        !timer.overallEnabled &&
        slide.content.scoringMode === "time_based"
      ) {
        issue(
          ["slides", index, "content", "scoringMode"],
          "Time-based scoring needs the overall timer in participant-paced mode.",
        );
      }
    });

    // showAfterQuestions lists scored questions of this deck: a ranking only changes after one.
    settings.leaderboard.showAfterQuestions.forEach((slideId, index) => {
      const slide = slides.find((candidate) => candidate.slideId === slideId);
      const path = ["settings", "leaderboard", "showAfterQuestions", index];
      if (!slide) issue(path, "Choose a slide from this deck.");
      else if (slide.type !== "mcq" || slide.content.poll)
        issue(
          path,
          "Choose a scored question; the ranking only changes after one.",
        );
    });
  });

/**
 * Extra rules a deck must meet before the quiz can be scheduled or its lobby opened.
 * Drafts may break these while the host is still building (e.g. the leaderboard is on
 * by default before any question exists); scheduled quizzes must keep meeting them.
 */
export function checkCompleteDeck(
  deck: { slides: readonly PulseSlide[]; settings: PulseSettings },
  issue: ConfigIssue,
) {
  const { slides, settings } = deck;
  const questions = slides.filter((slide) => slide.type === "mcq");
  const scored = questions.filter((slide) => !slide.content.poll);
  if (questions.length === 0)
    issue(
      ["slides"],
      "Add at least one question before the quiz can be scheduled.",
    );
  if (scored.length === 0) {
    const noScore = "This deck has no scored questions";
    if (settings.leaderboard.enabled)
      issue(
        ["settings", "leaderboard", "enabled"],
        `${noScore}, so there is no ranking to show. Turn the leaderboard off or add a scored question.`,
      );
    if (settings.reveal.showCorrectAnswer)
      issue(
        ["settings", "reveal", "showCorrectAnswer"],
        `${noScore}, so there is no correct answer to reveal. Untick this or add a scored question.`,
      );
    if (settings.reveal.showAnswerReview)
      issue(
        ["settings", "reveal", "showAnswerReview"],
        `${noScore}, so there is nothing to review. Untick this or add a scored question.`,
      );
    if (settings.reveal.showParticipantScore)
      issue(
        ["settings", "reveal", "showParticipantScore"],
        `${noScore}, so every score is 0. Untick this or add a scored question.`,
      );
  }
  if (
    settings.randomization.enabled &&
    settings.randomization.randomizeQuestions &&
    questions.length < 2
  )
    issue(
      ["settings", "randomization", "randomizeQuestions"],
      "Add at least two questions to shuffle, or untick this.",
    );
}

/** Draft rules plus the complete-deck rules: what Phase 3 checks before scheduling or opening the lobby. */
export const pulseCompleteDeckSchema = pulseDeckSchema.superRefine(
  (deck, ctx) =>
    checkCompleteDeck(deck, (path, message) =>
      ctx.addIssue({ code: "custom", path, message }),
    ),
);

/** A scheduled quiz is ready to run, so every save must keep its deck complete. */
export function pulseDeckSchemaForStatus(status: PulseQuizStatus) {
  return status === "draft" ? pulseDeckSchema : pulseCompleteDeckSchema;
}

/** Order-preserving 0..n-1 renumbering; unaffected slides keep their relative order. */
export function normalizeSlideOrder<T extends { order: number }>(
  slides: readonly T[],
): T[] {
  return slides
    .map((slide, index) => ({ slide, index }))
    .sort((a, b) => a.slide.order - b.slide.order || a.index - b.index)
    .map(({ slide }, order) => ({ ...slide, order }));
}

/** Parses stored delivery/registration/settings, filling defaults for anything missing. */
export function readStoredConfig(raw: {
  delivery?: unknown;
  registration?: unknown;
  settings?: unknown;
}) {
  const read = <S extends z.ZodType>(
    schema: S,
    value: unknown,
  ): z.output<S> => {
    const parsed = schema.safeParse(value ?? {});
    return parsed.success ? parsed.data : schema.parse({});
  };
  return {
    delivery: read(pulseDeliverySchema, raw.delivery),
    registration: read(pulseRegistrationSchema, raw.registration),
    settings: read(pulseSettingsSchema, raw.settings),
  };
}

/** Sorts raw client slides by `order` (stable) and renumbers 0..n-1; validation happens afterwards. */
export function normalizeRawSlides(slides: readonly unknown[]): unknown[] {
  const orderOf = (slide: unknown, index: number) => {
    const order = (slide as { order?: unknown } | null)?.order;
    return typeof order === "number" && Number.isFinite(order) ? order : index;
  };
  return slides
    .map((slide, index) => ({ slide, index, order: orderOf(slide, index) }))
    .sort((a, b) => a.order - b.order || a.index - b.index)
    .map(({ slide }, order) =>
      slide && typeof slide === "object" && !Array.isArray(slide)
        ? { ...slide, order }
        : slide,
    );
}

/* ---------- Stored documents (Phase 1 containers stay readable) ---------- */

const asRecord = (value: unknown): Record<string, unknown> =>
  value && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};
const asString = (value: unknown) => (typeof value === "string" ? value : "");
const asBool = (value: unknown) => value === true;

/**
 * Coerces a stored slide to the editor shape. Phase 1 slides were stored with an empty
 * `content`, so missing values become empty defaults instead of failing the load; the
 * editor then reports what the host must fill in. The result is not guaranteed valid.
 */
export function readStoredSlide(
  stored: object,
  fallbackOrder = 0,
  defaultPoints = PULSE_DEFAULT_MCQ_POINTS,
): PulseSlide {
  const raw = stored as Record<string, unknown>;
  const content = asRecord(raw.content);
  const slideId = asString(raw.slideId);
  const order = typeof raw.order === "number" ? raw.order : fallbackOrder;
  if (raw.type === "mcq") {
    const scoringMode =
      content.scoringMode === "full" ||
      content.scoringMode === "time_based" ||
      content.scoringMode === null
        ? content.scoringMode
        : undefined;
    return {
      slideId,
      order,
      type: "mcq",
      content: {
        text: asString(content.text),
        options: Array.isArray(content.options)
          ? content.options.map(asString)
          : [],
        correctOptions: Array.isArray(content.correctOptions)
          ? content.correctOptions.filter(
              (n): n is number => typeof n === "number",
            )
          : [],
        multipleAnswers: asBool(content.multipleAnswers),
        poll: asBool(content.poll),
        points:
          typeof content.points === "number" ? content.points : defaultPoints,
        ...(typeof content.penalty === "number"
          ? { penalty: content.penalty }
          : {}),
        ...(typeof content.partialCredit === "boolean"
          ? { partialCredit: content.partialCredit }
          : {}),
        ...(typeof content.minimumSpeedFactor === "number"
          ? { minimumSpeedFactor: content.minimumSpeedFactor }
          : {}),
        ...(scoringMode !== undefined ? { scoringMode } : {}),
        timerSeconds:
          typeof content.timerSeconds === "number"
            ? content.timerSeconds
            : null,
      },
    };
  }
  if (raw.type === "qa") {
    return {
      slideId,
      order,
      type: "qa",
      content: {
        anonymous:
          typeof content.anonymous === "boolean" ? content.anonymous : true,
        publicQuestions:
          typeof content.publicQuestions === "boolean"
            ? content.publicQuestions
            : true,
        allowUpvotes:
          typeof content.allowUpvotes === "boolean"
            ? content.allowUpvotes
            : true,
      },
    };
  }
  return {
    slideId,
    order,
    type: "info",
    content: { markdown: asString(content.markdown) },
  };
}

/**
 * True when a stored deck holds a slide type the editor can't represent (e.g. a `qa`
 * slide, which is out of scope). Such a deck is refused rather than coerced, so an
 * unsupported slide is never silently rewritten or dropped by a save.
 */
export function hasUnsupportedSlides(
  raw: readonly object[] | undefined | null,
): boolean {
  return (raw ?? []).some(
    (slide) =>
      !(PULSE_SLIDE_TYPES as readonly unknown[]).includes(
        (slide as { type?: unknown }).type,
      ),
  );
}

export function readStoredSlides(
  raw: readonly object[] | undefined | null,
  defaultPoints?: number,
): PulseSlide[] {
  return normalizeSlideOrder(
    (raw ?? []).map((slide, index) =>
      readStoredSlide(slide, index, defaultPoints),
    ),
  );
}
