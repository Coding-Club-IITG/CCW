"use client";

import type { ReactNode } from "react";

import {
  PULSE_DECK_LIMITS,
  PULSE_DELIVERY_MODES,
  PULSE_REGISTRATION_FIELD_LABELS,
  PULSE_REGISTRATION_FIELD_TYPES,
  PULSE_REGISTRATION_LIMITS,
  PULSE_SCORING_MODES,
  type PulseRegistrationFieldType,
  type PulseScoringMode,
} from "@/lib/pulse/constants";
import type {
  PulseDelivery,
  PulseRegistration,
  PulseSettings,
  PulseSlide,
} from "@/lib/pulse/deckSchemas";
import {
  isRegistrationChoice,
  type PulseRegistrationField,
} from "@/lib/pulse/registrationSchemas";
import Button from "@/components/shared/Button";

import styles from "./PulseSettingsPanel.module.scss";

interface PulseSettingsPanelProps {
  delivery: PulseDelivery;
  registration: PulseRegistration;
  settings: PulseSettings;
  slides: PulseSlide[];
  readOnly: boolean;
  /** The server's field errors, keyed like "delivery.navigation". */
  errors: Record<string, string[]>;
  onChange: (patch: {
    delivery?: PulseDelivery;
    registration?: PulseRegistration;
    settings?: PulseSettings;
  }) => void;
}

const MODE_LABELS: Record<(typeof PULSE_DELIVERY_MODES)[number], string> = {
  "host-paced": "Host-paced",
  "participant-paced": "Participant-paced",
};
const SCORING_MODE_LABELS: Record<PulseScoringMode, string> = {
  full: "Full points (100% for a correct answer)",
  time_based: "Time-based (100% down to 50% at deadline)",
};

// The design-doc rules behind each option that a delivery mode rules out.
const FREE_NAVIGATION_RULE =
  "Free navigation needs participant-paced delivery; host-paced navigation is sequential.";
const ANSWER_CONTROLLER_RULE = "The answer controller is a host-paced option.";
const PER_QUESTION_TIMER_RULE =
  "Per-question timers are only supported in host-paced mode; only the overall timer applies.";
const OVERALL_TIMER_RULE =
  "Participant-paced quizzes always use the overall timer.";
const TIME_BASED_RULE =
  "Time-based scoring is only available in host-paced quizzes with per-question timers.";
const AFTER_QUESTIONS_RULE =
  "Showing the leaderboard after a question needs host-paced delivery.";

function Field({
  label,
  htmlFor,
  hint,
  errors,
  name,
  children,
}: {
  label: string;
  htmlFor?: string;
  hint?: string;
  errors: Record<string, string[]>;
  name: string;
  children: ReactNode;
}) {
  const messages = Object.entries(errors)
    .filter(([key]) => key === name || key.startsWith(`${name}.`))
    .flatMap(([, value]) => value);
  return (
    <div className={styles.field}>
      <label htmlFor={htmlFor}>{label}</label>
      {children}
      {hint ? <p className={styles.hint}>{hint}</p> : null}
      {messages.length ? (
        <p className={styles.error} role="alert">
          {messages.join(" ")}
        </p>
      ) : null}
    </div>
  );
}

function Check({
  label,
  checked,
  disabled,
  hint,
  errors,
  name,
  onChange,
}: {
  label: string;
  checked: boolean;
  disabled?: boolean;
  hint?: string;
  errors: Record<string, string[]>;
  name: string;
  onChange: (checked: boolean) => void;
}) {
  const messages = Object.entries(errors)
    .filter(([key]) => key === name)
    .flatMap(([, value]) => value);
  return (
    <div className={styles.check}>
      <label>
        <input
          type="checkbox"
          checked={checked}
          disabled={disabled}
          onChange={(event) => onChange(event.target.checked)}
        />
        {label}
      </label>
      {hint ? <p className={styles.hint}>{hint}</p> : null}
      {messages.length ? (
        <p className={styles.error} role="alert">
          {messages.join(" ")}
        </p>
      ) : null}
    </div>
  );
}

function RegistrationFieldsEditor({
  fields,
  errors,
  onChange,
}: {
  fields: PulseRegistrationField[];
  errors: Record<string, string[]>;
  onChange: (fields: PulseRegistrationField[]) => void;
}) {
  const limits = PULSE_REGISTRATION_LIMITS;
  const update = (index: number, patch: Partial<PulseRegistrationField>) =>
    onChange(
      fields.map((field, i) => (i === index ? { ...field, ...patch } : field)),
    );
  const move = (index: number, target: number) => {
    const next = [...fields];
    const [field] = next.splice(index, 1);
    next.splice(target, 0, field);
    onChange(next);
  };

  return (
    <div className={styles.registrationFields}>
      <h3 className={styles.label}>Custom registration fields</h3>
      {fields.length === 0 && (
        <p className={styles.hint}>No custom fields configured.</p>
      )}
      {fields.map((field, index) => {
        const name = `registration.fields.${index}`;
        const id = `registration-${field.fieldId}`;
        return (
          <fieldset key={field.fieldId} className={styles.registrationField}>
            <legend>Field {index + 1}</legend>
            <Field
              label="Label"
              htmlFor={`${id}-label`}
              errors={errors}
              name={`${name}.label`}
            >
              <input
                id={`${id}-label`}
                type="text"
                maxLength={limits.maxLabelLength}
                value={field.label}
                onChange={(event) =>
                  update(index, { label: event.target.value })
                }
              />
            </Field>
            <Field
              label="Field type"
              htmlFor={`${id}-type`}
              errors={errors}
              name={`${name}.type`}
            >
              <select
                id={`${id}-type`}
                value={field.type}
                onChange={(event) => {
                  const type = event.target.value as PulseRegistrationFieldType;
                  update(index, {
                    type,
                    options: isRegistrationChoice(type)
                      ? isRegistrationChoice(field.type)
                        ? field.options
                        : ["", ""]
                      : [],
                  });
                }}
              >
                {PULSE_REGISTRATION_FIELD_TYPES.map((type) => (
                  <option key={type} value={type}>
                    {PULSE_REGISTRATION_FIELD_LABELS[type]}
                  </option>
                ))}
              </select>
            </Field>
            <Check
              label="Required"
              checked={field.required}
              errors={errors}
              name={`${name}.required`}
              onChange={(required) => update(index, { required })}
            />
            {isRegistrationChoice(field.type) && (
              <Field
                label="Options"
                htmlFor={`${id}-option-0`}
                errors={errors}
                name={`${name}.options`}
              >
                {field.options.map((option, optionIndex) => (
                  <div className={styles.registrationOption} key={optionIndex}>
                    <input
                      id={`${id}-option-${optionIndex}`}
                      aria-label={`Option ${optionIndex + 1}`}
                      type="text"
                      maxLength={limits.maxOptionLength}
                      value={option}
                      onChange={(event) =>
                        update(index, {
                          options: field.options.map((value, i) =>
                            i === optionIndex ? event.target.value : value,
                          ),
                        })
                      }
                    />
                    <Button
                      size="small"
                      variant="ghost"
                      disabled={field.options.length <= 2}
                      aria-label={`Remove option ${optionIndex + 1}`}
                      onClick={() =>
                        update(index, {
                          options: field.options.filter(
                            (_, i) => i !== optionIndex,
                          ),
                        })
                      }
                    >
                      Remove
                    </Button>
                  </div>
                ))}
                <Button
                  size="small"
                  disabled={field.options.length >= limits.maxOptions}
                  onClick={() =>
                    update(index, { options: [...field.options, ""] })
                  }
                >
                  Add option
                </Button>
              </Field>
            )}
            {errors[`${name}.fieldId`]?.map((error) => (
              <p key={error} className={styles.error} role="alert">
                {error}
              </p>
            ))}
            <div className={styles.registrationActions}>
              <Button
                size="small"
                disabled={index === 0}
                aria-label={`Move field ${index + 1} up`}
                onClick={() => move(index, index - 1)}
              >
                Up
              </Button>
              <Button
                size="small"
                disabled={index === fields.length - 1}
                aria-label={`Move field ${index + 1} down`}
                onClick={() => move(index, index + 1)}
              >
                Down
              </Button>
              <Button
                size="small"
                variant="danger"
                aria-label={`Remove field ${index + 1}`}
                onClick={() => onChange(fields.filter((_, i) => i !== index))}
              >
                Remove
              </Button>
            </div>
          </fieldset>
        );
      })}
      {errors["registration.fields"]?.map((error) => (
        <p key={error} className={styles.error} role="alert">
          {error}
        </p>
      ))}
      <Button
        size="small"
        disabled={fields.length >= limits.maxFields}
        onClick={() =>
          onChange([
            ...fields,
            {
              fieldId: globalThis.crypto.randomUUID(),
              label: "",
              type: "short-text",
              required: false,
              options: [],
            },
          ])
        }
      >
        Add registration field
      </Button>
    </div>
  );
}

export default function PulseSettingsPanel({
  delivery,
  registration,
  settings,
  slides,
  readOnly,
  errors,
  onChange,
}: PulseSettingsPanelProps) {
  const hostPaced = delivery.mode === "host-paced";
  const { timer, scoring, reveal, randomization, leaderboard } = settings;
  const setDelivery = (patch: Partial<PulseDelivery>) =>
    onChange({ delivery: { ...delivery, ...patch } });
  const setRegistration = (patch: Partial<PulseRegistration>) =>
    onChange({ registration: { ...registration, ...patch } });
  const setSettings = <K extends keyof PulseSettings>(
    section: K,
    patch: Partial<PulseSettings[K]>,
  ) =>
    onChange({
      settings: { ...settings, [section]: { ...settings[section], ...patch } },
    });

  // The leaderboard can only follow a scored question: the ranking doesn't change after a poll.
  const mcqSlides = slides
    .map((slide, index) => ({ slide, index }))
    .filter(({ slide }) => slide.type === "mcq" && !slide.content.poll);
  // Listed slides that can't be chosen any more (deleted, or now a poll/info slide) stay
  // visible so the host can untick them.
  const choosable = new Set(mcqSlides.map(({ slide }) => slide.slideId));
  const known = new Set(slides.map((slide) => slide.slideId));
  const stale = leaderboard.showAfterQuestions.filter(
    (id) => !choosable.has(id),
  );
  const toggleLeaderboardSlide = (slideId: string, on: boolean) =>
    setSettings("leaderboard", {
      showAfterQuestions: on
        ? [...leaderboard.showAfterQuestions, slideId]
        : leaderboard.showAfterQuestions.filter((id) => id !== slideId),
    });

  return (
    <div className={styles.panel}>
      <fieldset className={styles.section} disabled={readOnly}>
        <legend>Delivery</legend>
        <Field
          label="Delivery mode"
          htmlFor="delivery-mode"
          errors={errors}
          name="delivery.mode"
        >
          <select
            id="delivery-mode"
            value={delivery.mode}
            onChange={(event) => {
              const mode = event.target.value as PulseDelivery["mode"];
              if (mode === "host-paced") {
                setDelivery({ mode, navigation: "sequential" });
                return;
              }
              // Participant-paced: switch off what only works host-paced, and keep the overall timer on.
              onChange({
                delivery: { ...delivery, mode, displayMode: "full-prompt" },
                settings: {
                  ...settings,
                  timer: {
                    ...timer,
                    perQuestionEnabled: false,
                    overallEnabled: true,
                  },
                  scoring: { mode: "full" },
                  leaderboard: { ...leaderboard, showAfterQuestions: [] },
                },
              });
            }}
          >
            {PULSE_DELIVERY_MODES.map((mode) => (
              <option key={mode} value={mode}>
                {MODE_LABELS[mode]}
              </option>
            ))}
          </select>
        </Field>
        <Field
          label="Navigation"
          htmlFor="delivery-navigation"
          errors={errors}
          name="delivery.navigation"
          hint={
            hostPaced
              ? FREE_NAVIGATION_RULE
              : "Free lets participants visit any slide; sequential moves forward only."
          }
        >
          <select
            id="delivery-navigation"
            value={delivery.navigation}
            onChange={(event) =>
              setDelivery({
                navigation: event.target.value as PulseDelivery["navigation"],
              })
            }
          >
            <option value="sequential">Sequential</option>
            <option
              value="free"
              disabled={hostPaced}
              title={hostPaced ? FREE_NAVIGATION_RULE : undefined}
            >
              Free
            </option>
          </select>
        </Field>
        <Field
          label="Display mode"
          htmlFor="delivery-display"
          errors={errors}
          name="delivery.displayMode"
          hint={hostPaced ? undefined : ANSWER_CONTROLLER_RULE}
        >
          <select
            id="delivery-display"
            value={delivery.displayMode}
            onChange={(event) =>
              setDelivery({
                displayMode: event.target.value as PulseDelivery["displayMode"],
              })
            }
          >
            <option value="full-prompt">Full prompt</option>
            <option
              value="answer-controller"
              disabled={!hostPaced}
              title={hostPaced ? undefined : ANSWER_CONTROLLER_RULE}
            >
              Answer controller
            </option>
          </select>
        </Field>
      </fieldset>

      <fieldset className={styles.section} disabled={readOnly}>
        <legend>Registration</legend>
        <Check
          label="Allow IITG accounts"
          checked={registration.allowIITGAccounts}
          errors={errors}
          name="registration.allowIITGAccounts"
          onChange={(allowIITGAccounts) =>
            setRegistration({ allowIITGAccounts })
          }
        />
        <Field
          label="Maximum participants"
          htmlFor="registration-max"
          errors={errors}
          name="registration.maxParticipants"
        >
          <input
            id="registration-max"
            type="number"
            min={1}
            max={PULSE_DECK_LIMITS.maxParticipants}
            step={1}
            value={registration.maxParticipants}
            onChange={(event) =>
              setRegistration({ maxParticipants: Number(event.target.value) })
            }
          />
        </Field>
        <Check
          label="Allow late join"
          checked={registration.allowLateJoin}
          errors={errors}
          name="registration.allowLateJoin"
          onChange={(allowLateJoin) => setRegistration({ allowLateJoin })}
        />
        <RegistrationFieldsEditor
          fields={registration.fields}
          errors={errors}
          onChange={(fields) => setRegistration({ fields })}
        />
      </fieldset>

      <fieldset className={styles.section} disabled={readOnly}>
        <legend>Timers</legend>
        <Check
          label="Overall quiz timer"
          checked={timer.overallEnabled}
          disabled={!hostPaced && timer.overallEnabled}
          errors={errors}
          name="settings.timer.overallEnabled"
          hint={hostPaced ? undefined : OVERALL_TIMER_RULE}
          onChange={(overallEnabled) =>
            setSettings("timer", { overallEnabled })
          }
        />
        <Field
          label="Overall duration (seconds)"
          htmlFor="timer-overall"
          errors={errors}
          name="settings.timer.overallDurationSeconds"
        >
          <input
            id="timer-overall"
            type="number"
            min={1}
            max={PULSE_DECK_LIMITS.maxOverallSeconds}
            step={1}
            value={timer.overallDurationSeconds}
            disabled={!timer.overallEnabled}
            onChange={(event) =>
              setSettings("timer", {
                overallDurationSeconds: Number(event.target.value),
              })
            }
          />
        </Field>
        <Check
          label="Per-question timers"
          checked={timer.perQuestionEnabled}
          disabled={!hostPaced && !timer.perQuestionEnabled}
          errors={errors}
          name="settings.timer.perQuestionEnabled"
          hint={hostPaced ? undefined : PER_QUESTION_TIMER_RULE}
          onChange={(perQuestionEnabled) =>
            setSettings("timer", { perQuestionEnabled })
          }
        />
      </fieldset>

      <fieldset className={styles.section} disabled={readOnly}>
        <legend>Scoring</legend>
        <Field
          label="Scoring mode"
          htmlFor="scoring-mode"
          errors={errors}
          name="settings.scoring.mode"
          hint={
            scoring.mode === "time_based"
              ? "A correct answer earns 100% of its points when given instantly, falling linearly to 50% at the question's deadline; a wrong answer scores 0. Every scored question needs a timer."
              : "A correct answer earns all of its points. There is no negative marking: a wrong answer or no answer scores 0."
          }
        >
          <select
            id="scoring-mode"
            value={scoring.mode}
            onChange={(event) =>
              setSettings("scoring", {
                mode: event.target.value as PulseSettings["scoring"]["mode"],
              })
            }
          >
            <option value="full">Full points</option>
            <option
              value="time_based"
              disabled={!hostPaced}
              title={hostPaced ? undefined : TIME_BASED_RULE}
            >
              Time-based (100% → 50%)
            </option>
          </select>
        </Field>
      </fieldset>

      <fieldset className={styles.section} disabled={readOnly}>
        <legend>Reveal</legend>
        <Check
          label="Show correct answer"
          checked={reveal.showCorrectAnswer}
          errors={errors}
          name="settings.reveal.showCorrectAnswer"
          onChange={(showCorrectAnswer) =>
            setSettings("reveal", { showCorrectAnswer })
          }
        />
        <Check
          label="Show participant score"
          checked={reveal.showParticipantScore}
          errors={errors}
          name="settings.reveal.showParticipantScore"
          onChange={(showParticipantScore) =>
            setSettings("reveal", { showParticipantScore })
          }
        />
        <Check
          label="Show answer review"
          checked={reveal.showAnswerReview}
          errors={errors}
          name="settings.reveal.showAnswerReview"
          onChange={(showAnswerReview) =>
            setSettings("reveal", { showAnswerReview })
          }
        />
      </fieldset>

      <fieldset className={styles.section} disabled={readOnly}>
        <legend>Randomization</legend>
        <Check
          label="Randomization enabled"
          checked={randomization.enabled}
          errors={errors}
          name="settings.randomization.enabled"
          hint={
            hostPaced
              ? "Host-paced: shuffled once for the whole room, so everyone (and the shared screen) sees the same order."
              : "Participant-paced: each participant gets their own shuffle."
          }
          onChange={(enabled) =>
            setSettings(
              "randomization",
              enabled
                ? { enabled }
                : {
                    enabled,
                    randomizeQuestions: false,
                    randomizeOptions: false,
                  },
            )
          }
        />
        <Check
          label="Randomize questions"
          checked={randomization.randomizeQuestions}
          disabled={!randomization.enabled && !randomization.randomizeQuestions}
          errors={errors}
          name="settings.randomization.randomizeQuestions"
          onChange={(randomizeQuestions) =>
            setSettings("randomization", { randomizeQuestions })
          }
        />
        <Check
          label="Randomize options"
          checked={randomization.randomizeOptions}
          disabled={!randomization.enabled && !randomization.randomizeOptions}
          errors={errors}
          name="settings.randomization.randomizeOptions"
          onChange={(randomizeOptions) =>
            setSettings("randomization", { randomizeOptions })
          }
        />
      </fieldset>

      <fieldset className={styles.section} disabled={readOnly}>
        <legend>Leaderboard</legend>
        <Check
          label="Leaderboard enabled"
          checked={leaderboard.enabled}
          errors={errors}
          name="settings.leaderboard.enabled"
          onChange={(enabled) =>
            setSettings(
              "leaderboard",
              enabled
                ? { enabled, showManually: true, showAtEnd: true }
                : {
                    enabled,
                    showManually: false,
                    showAtEnd: false,
                    showAfterQuestions: [],
                  },
            )
          }
        />
        <Check
          label="Host can show it manually"
          checked={leaderboard.showManually}
          disabled={!leaderboard.enabled && !leaderboard.showManually}
          errors={errors}
          name="settings.leaderboard.showManually"
          onChange={(showManually) =>
            setSettings("leaderboard", { showManually })
          }
        />
        <Check
          label="Show at the end"
          checked={leaderboard.showAtEnd}
          disabled={!leaderboard.enabled && !leaderboard.showAtEnd}
          errors={errors}
          name="settings.leaderboard.showAtEnd"
          onChange={(showAtEnd) => setSettings("leaderboard", { showAtEnd })}
        />
        <div className={styles.field}>
          <span className={styles.label}>Show after these questions</span>
          {!hostPaced ? (
            <p className={styles.hint}>{AFTER_QUESTIONS_RULE}</p>
          ) : mcqSlides.length === 0 && stale.length === 0 ? (
            <p className={styles.hint}>Add scored questions to choose them.</p>
          ) : null}
          {mcqSlides.map(({ slide, index }) => (
            <label key={slide.slideId} className={styles.inline}>
              <input
                type="checkbox"
                checked={leaderboard.showAfterQuestions.includes(slide.slideId)}
                disabled={
                  (!hostPaced || !leaderboard.enabled) &&
                  !leaderboard.showAfterQuestions.includes(slide.slideId)
                }
                onChange={(event) =>
                  toggleLeaderboardSlide(slide.slideId, event.target.checked)
                }
              />
              Slide {index + 1}
              {slide.type === "mcq" && slide.content.text
                ? ` — ${slide.content.text}`
                : ""}
            </label>
          ))}
          {stale.map((slideId) => (
            <label key={slideId} className={styles.inline}>
              <input
                type="checkbox"
                checked
                onChange={() => toggleLeaderboardSlide(slideId, false)}
              />
              {known.has(slideId)
                ? `Slide ${slides.findIndex((slide) => slide.slideId === slideId) + 1} (not a scored question)`
                : "A slide that is no longer in the deck"}
            </label>
          ))}
          {(() => {
            const messages = [
              ...new Set(
                Object.entries(errors)
                  .filter(([key]) =>
                    key.startsWith("settings.leaderboard.showAfterQuestions"),
                  )
                  .flatMap(([, m]) => m),
              ),
            ];
            return messages.length ? (
              <p className={styles.error} role="alert">
                {messages.join(" ")}
              </p>
            ) : null;
          })()}
        </div>
      </fieldset>
    </div>
  );
}
