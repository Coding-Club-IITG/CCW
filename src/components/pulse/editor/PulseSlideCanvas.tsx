"use client";

import { Plus, Trash2 } from "lucide-react";

import Button from "@/components/shared/Button";
import InlineNotice from "@/components/shared/InlineNotice";
import MarkdownEditor from "@/components/shared/MarkdownEditor";
import {
  PULSE_DECK_LIMITS,
  PULSE_DEFAULT_MCQ_POINTS,
  PULSE_SCORING_MODES,
  PULSE_SLIDE_TYPES,
  type PulseScoringMode,
  type PulseSlideType,
} from "@/lib/pulse/constants";
import type { PulseSettings, PulseSlide } from "@/lib/pulse/deckSchemas";
import { validatePulseMarkdown } from "@/lib/pulse/markdownPolicy";

import PulseMarkdownRenderer from "./PulseMarkdownRenderer";
import { SLIDE_TYPE_LABELS } from "./PulseSlideSidebar";
import styles from "./PulseSlideCanvas.module.scss";

type McqSlide = Extract<PulseSlide, { type: "mcq" }>;
type QaSlide = Extract<PulseSlide, { type: "qa" }>;

const SCORING_MODE_LABELS: Record<PulseScoringMode, string> = {
  full: "Full points",
  time_based: "Time-based",
};

interface PulseSlideCanvasProps {
  slide: PulseSlide | null;
  index: number;
  readOnly: boolean;
  /** Per-question timers are only meaningful in host-paced mode with them enabled. */
  timerEnabled: boolean;
  quizScoring: PulseSettings["scoring"];
  /** Previous slide types whose content is preserved in the draft stash for this slide. */
  stashedTypes: PulseSlideType[];
  /** The server's field errors for this slide, keyed like "content.text". */
  errors: Record<string, string[]>;
  onChange: (slideId: string, patch: Partial<PulseSlide["content"]>) => void;
  onChangeType: (slideId: string, nextType: PulseSlideType) => void;
  onAddOption: (slideId: string) => void;
  onRemoveOption: (slideId: string, optionIndex: number) => void;
  onSetCorrect: (
    slideId: string,
    optionIndex: number,
    correct: boolean,
  ) => void;
}

function FieldErrors({
  errors,
  name,
  extra = [],
}: {
  errors: Record<string, string[]>;
  name: string;
  extra?: string[];
}) {
  const serverMessages = Object.entries(errors)
    .filter(([key]) => key === name || key.startsWith(`${name}.`))
    .flatMap(([, value]) => value);
  const messages = Array.from(new Set([...serverMessages, ...extra]));
  return messages.length ? (
    <p className={styles.error} role="alert">
      {messages.join(" ")}
    </p>
  ) : null;
}

export default function PulseSlideCanvas({
  slide,
  index,
  readOnly,
  timerEnabled,
  quizScoring,
  stashedTypes,
  errors,
  onChange,
  onChangeType,
  onAddOption,
  onRemoveOption,
  onSetCorrect,
}: PulseSlideCanvasProps) {
  if (!slide) {
    return (
      <section className={styles.canvas} aria-label="Slide canvas">
        <p className={styles.empty}>
          Select a slide, or add one, to start editing.
        </p>
      </section>
    );
  }
  const id = slide.slideId;
  const preservedLabels = stashedTypes.map((type) => SLIDE_TYPE_LABELS[type]);

  return (
    <section className={styles.canvas} aria-label={`Slide ${index + 1} canvas`}>
      <div className={styles.header}>
        <h2 className={styles.title}>Slide {index + 1}</h2>
        <div className={styles.typeControl}>
          <label htmlFor={`slide-type-${id}`}>Slide type</label>
          <select
            id={`slide-type-${id}`}
            value={slide.type}
            disabled={readOnly}
            onChange={(event) =>
              onChangeType(id, event.target.value as PulseSlideType)
            }
          >
            {PULSE_SLIDE_TYPES.map((type) => (
              <option key={type} value={type}>
                {SLIDE_TYPE_LABELS[type]}
              </option>
            ))}
          </select>
        </div>
      </div>

      {preservedLabels.length > 0 ? (
        <InlineNotice tone="info">
          Previous {preservedLabels.join(" and ")} content for this slide is
          preserved in your draft if you switch back.
        </InlineNotice>
      ) : null}

      {slide.type === "info" ? (
        <InfoFields
          slide={slide}
          readOnly={readOnly}
          errors={errors}
          onChange={onChange}
        />
      ) : slide.type === "mcq" ? (
        <McqFields
          slide={slide}
          readOnly={readOnly}
          timerEnabled={timerEnabled}
          quizScoring={quizScoring}
          errors={errors}
          onChange={onChange}
          onAddOption={onAddOption}
          onRemoveOption={onRemoveOption}
          onSetCorrect={onSetCorrect}
        />
      ) : (
        <QaFields
          slide={slide}
          readOnly={readOnly}
          errors={errors}
          onChange={onChange}
        />
      )}
    </section>
  );
}

function InfoFields({
  slide,
  readOnly,
  errors,
  onChange,
}: {
  slide: Extract<PulseSlide, { type: "info" }>;
  readOnly: boolean;
  errors: Record<string, string[]>;
  onChange: (slideId: string, patch: Partial<PulseSlide["content"]>) => void;
}) {
  const { slideId: id, content } = slide;
  const policyErrors = validatePulseMarkdown(content.markdown, {
    allowEmpty: true,
  });

  return (
    <>
      <div className={styles.field}>
        <label htmlFor={`markdown-${id}`}>Content (Markdown)</label>
        {readOnly ? null : (
          <MarkdownEditor
            id={`markdown-${id}`}
            value={content.markdown}
            onChange={(markdown) => onChange(id, { markdown })}
            rows={10}
            renderPreview={(value) => <PulseMarkdownRenderer content={value} />}
          />
        )}
        <FieldErrors
          errors={errors}
          name="content.markdown"
          extra={policyErrors}
        />
      </div>

      <div className={styles.previewSection}>
        <h3 className={styles.previewLabel}>Rendered preview</h3>
        <div
          className={styles.previewBox}
          role="region"
          aria-label="Rendered content preview"
        >
          {content.markdown.trim().length > 0 ? (
            <PulseMarkdownRenderer content={content.markdown} />
          ) : (
            <p className={styles.hint}>
              Nothing to preview yet. Add Markdown content above.
            </p>
          )}
        </div>
      </div>
    </>
  );
}

function McqFields({
  slide,
  readOnly,
  timerEnabled,
  quizScoring,
  errors,
  onChange,
  onAddOption,
  onRemoveOption,
  onSetCorrect,
}: Pick<
  PulseSlideCanvasProps,
  | "readOnly"
  | "timerEnabled"
  | "quizScoring"
  | "errors"
  | "onChange"
  | "onAddOption"
  | "onRemoveOption"
  | "onSetCorrect"
> & { slide: McqSlide }) {
  const { content, slideId: id } = slide;
  const numberOrNull = (value: string) => (value === "" ? null : Number(value));
  const textPolicyErrors = validatePulseMarkdown(content.text, {
    allowEmpty: true,
  });
  const pointsErrors: string[] = [];
  const points =
    content.points ?? quizScoring.defaultPoints ?? PULSE_DEFAULT_MCQ_POINTS;
  if (!content.poll) {
    if (!Number.isInteger(points) || points < 1) {
      pointsErrors.push("Points must be at least 1.");
    } else if (points > PULSE_DECK_LIMITS.maxQuestionPoints) {
      pointsErrors.push(
        `Points can be at most ${PULSE_DECK_LIMITS.maxQuestionPoints}.`,
      );
    }
  }
  const timerErrors: string[] = [];
  if (content.timerSeconds !== null) {
    if (
      !Number.isInteger(content.timerSeconds) ||
      content.timerSeconds < PULSE_DECK_LIMITS.minQuestionSeconds
    ) {
      timerErrors.push(
        `Timer must be at least ${PULSE_DECK_LIMITS.minQuestionSeconds} seconds.`,
      );
    }
  }

  return (
    <>
      <div className={styles.field}>
        <label htmlFor={`text-${id}`}>Question</label>
        <textarea
          id={`text-${id}`}
          rows={3}
          value={content.text}
          readOnly={readOnly}
          onChange={(event) => onChange(id, { text: event.target.value })}
        />
        <FieldErrors
          errors={errors}
          name="content.text"
          extra={textPolicyErrors}
        />
      </div>

      <fieldset className={styles.options} disabled={readOnly}>
        <legend>
          {content.poll
            ? "Options (poll — no correct answer)"
            : "Options — mark the correct answer"}
        </legend>
        {content.options.map((option, i) => (
          <div key={i} className={styles.optionRow}>
            <input
              type={content.multipleAnswers ? "checkbox" : "radio"}
              name={`correct-${id}`}
              aria-label={`Option ${i + 1} is correct`}
              disabled={content.poll}
              checked={content.correctOptions.includes(i)}
              onChange={(event) => onSetCorrect(id, i, event.target.checked)}
            />
            <input
              type="text"
              aria-label={`Option ${i + 1}`}
              value={option}
              onChange={(event) =>
                onChange(id, {
                  options: content.options.map((o, j) =>
                    j === i ? event.target.value : o,
                  ),
                })
              }
            />
            <button
              type="button"
              className={styles.iconButton}
              aria-label={`Remove option ${i + 1}`}
              onClick={() => onRemoveOption(id, i)}
            >
              <Trash2 size={14} />
            </button>
            <FieldErrors errors={errors} name={`content.options.${i}`} />
          </div>
        ))}
        <FieldErrors errors={errors} name="content.options" />
        <FieldErrors errors={errors} name="content.correctOptions" />
        <Button size="small" onClick={() => onAddOption(id)}>
          <Plus size={12} aria-hidden="true" /> Add option
        </Button>
      </fieldset>

      <fieldset className={styles.checks} disabled={readOnly}>
        <legend>Question settings</legend>
        <label className={styles.check}>
          <input
            type="checkbox"
            checked={content.multipleAnswers}
            disabled={content.poll}
            onChange={(event) => {
              const multipleAnswers = event.target.checked;
              onChange(
                id,
                !multipleAnswers && content.correctOptions.length > 1
                  ? {
                      multipleAnswers,
                      correctOptions: content.correctOptions.slice(0, 1),
                    }
                  : { multipleAnswers },
              );
            }}
          />
          Allow multiple answers
        </label>
        <label className={styles.check}>
          <input
            type="checkbox"
            checked={content.poll}
            onChange={(event) => {
              const poll = event.target.checked;
              onChange(
                id,
                poll
                  ? {
                      poll: true,
                      correctOptions: [],
                      scoringMode: null,
                      penalty: undefined,
                      partialCredit: undefined,
                      minimumSpeedFactor: undefined,
                    }
                  : { poll: false },
              );
            }}
          />
          Poll (no correct answer, not scored)
        </label>
        <div className={styles.field}>
          <label htmlFor={`points-${id}`}>Points</label>
          <input
            id={`points-${id}`}
            type="number"
            min={1}
            max={PULSE_DECK_LIMITS.maxQuestionPoints}
            step={1}
            value={points}
            disabled={content.poll}
            onChange={(event) =>
              onChange(id, { points: Number(event.target.value) })
            }
          />
          {content.poll ? (
            <p className={styles.hint}>Polls are not scored.</p>
          ) : null}
          <FieldErrors
            errors={errors}
            name="content.points"
            extra={pointsErrors}
          />
        </div>
        <div className={styles.field}>
          <label htmlFor={`scoring-${id}`}>Scoring override</label>
          <select
            id={`scoring-${id}`}
            value={content.scoringMode ?? ""}
            disabled={content.poll}
            onChange={(event) => {
              const value = event.target.value;
              onChange(id, {
                scoringMode: value === "" ? null : (value as PulseScoringMode),
              });
            }}
          >
            <option value="">
              Use quiz default ({SCORING_MODE_LABELS[quizScoring.mode]})
            </option>
            {PULSE_SCORING_MODES.map((mode) => (
              <option key={mode} value={mode}>
                {SCORING_MODE_LABELS[mode]}
              </option>
            ))}
          </select>
          <FieldErrors errors={errors} name="content.scoringMode" />
        </div>
        <div className={styles.field}>
          <label htmlFor={`timer-${id}`}>Timer (seconds)</label>
          <div className={styles.inlineRow}>
            <input
              id={`timer-${id}`}
              type="number"
              min={PULSE_DECK_LIMITS.minQuestionSeconds}
              step={1}
              value={content.timerSeconds ?? ""}
              disabled={!timerEnabled}
              onChange={(event) =>
                onChange(id, { timerSeconds: numberOrNull(event.target.value) })
              }
            />
            {!timerEnabled && content.timerSeconds !== null && !readOnly ? (
              <Button
                size="small"
                onClick={() => onChange(id, { timerSeconds: null })}
              >
                Clear timer
              </Button>
            ) : null}
          </div>
          {timerEnabled ? null : (
            <p className={styles.hint}>
              Per-question timers are only configurable in host-paced delivery
              with per-question timers enabled.
            </p>
          )}
          <FieldErrors
            errors={errors}
            name="content.timerSeconds"
            extra={timerErrors}
          />
        </div>
      </fieldset>
    </>
  );
}

function QaFields({
  slide,
  readOnly,
  errors,
  onChange,
}: {
  slide: QaSlide;
  readOnly: boolean;
  errors: Record<string, string[]>;
  onChange: (slideId: string, patch: Partial<PulseSlide["content"]>) => void;
}) {
  const { content, slideId: id } = slide;

  return (
    <fieldset className={styles.checks} disabled={readOnly}>
      <legend>Q&A settings</legend>
      <label className={styles.check}>
        <input
          type="checkbox"
          checked={content.anonymous}
          onChange={(event) =>
            onChange(id, { anonymous: event.target.checked })
          }
        />
        Allow anonymous submissions
      </label>
      <p className={styles.hint}>
        When enabled, participants submit questions without revealing their
        identity to the room.
      </p>
      <FieldErrors errors={errors} name="content.anonymous" />

      <label className={styles.check}>
        <input
          type="checkbox"
          checked={content.publicQuestions}
          onChange={(event) =>
            onChange(id, { publicQuestions: event.target.checked })
          }
        />
        Show submitted questions publicly
      </label>
      <p className={styles.hint}>
        When disabled, submitted questions stay in the host moderation queue
        until approved.
      </p>
      <FieldErrors errors={errors} name="content.publicQuestions" />

      <label className={styles.check}>
        <input
          type="checkbox"
          checked={content.allowUpvotes}
          onChange={(event) =>
            onChange(id, { allowUpvotes: event.target.checked })
          }
        />
        Allow participants to upvote questions
      </label>
      <FieldErrors errors={errors} name="content.allowUpvotes" />
    </fieldset>
  );
}
