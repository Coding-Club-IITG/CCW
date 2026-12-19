"use client";

import { useId, useState, type FormEvent } from "react";

import { zodIssuesToFields } from "@/lib/api/result";
import { PULSE_REGISTRATION_LIMITS as LIMITS } from "@/lib/pulse/constants";
import {
  pulseRegistrationAnswersSchema,
  type PulseRegistrationAnswer,
  type PulseRegistrationAnswers,
  type PulseRegistrationField,
} from "@/lib/pulse/registrationSchemas";
import Button from "@/components/shared/Button";

import styles from "./PulseRegistrationForm.module.scss";

interface PulseRegistrationFormProps {
  fields: readonly PulseRegistrationField[];
  onSubmit?: (answers: PulseRegistrationAnswers) => void;
  disabled?: boolean;
  errors?: Record<string, string[]>;
}

/** Mount for a quiz's frozen registration schema; the caller owns submission and server errors. */
export default function PulseRegistrationForm({
  fields,
  onSubmit,
  disabled = false,
  errors = {},
}: PulseRegistrationFormProps) {
  const prefix = useId();
  const [answers, setAnswers] = useState<PulseRegistrationAnswers>({});
  const [validationErrors, setValidationErrors] = useState<
    Record<string, string[]>
  >({});

  const setAnswer = (
    fieldId: string,
    value: PulseRegistrationAnswer | undefined,
  ) => {
    setAnswers((current) => {
      const next = { ...current };
      if (value === undefined) delete next[fieldId];
      else next[fieldId] = value;
      return next;
    });
    setValidationErrors((current) =>
      Object.fromEntries(
        Object.entries(current).filter(
          ([key]) =>
            key !== "_form" &&
            key !== fieldId &&
            !key.startsWith(`${fieldId}.`),
        ),
      ),
    );
  };

  const messagesFor = (name: string) => [
    ...new Set(
      [errors, validationErrors].flatMap((source) =>
        Object.entries(source)
          .filter(([key]) => key === name || key.startsWith(`${name}.`))
          .flatMap(([, messages]) => messages),
      ),
    ),
  ];

  const submit = (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (disabled || !onSubmit) return;
    const submitted = { ...answers };
    for (const field of fields) {
      if (
        field.type === "number" &&
        typeof submitted[field.fieldId] === "string"
      )
        submitted[field.fieldId] = Number(submitted[field.fieldId]);
    }
    const parsed = pulseRegistrationAnswersSchema(fields).safeParse(submitted);
    if (!parsed.success) {
      setValidationErrors(zodIssuesToFields(parsed.error.issues));
      return;
    }
    setValidationErrors({});
    onSubmit(parsed.data);
  };

  return (
    <form className={styles.form} onSubmit={submit} noValidate>
      <fieldset className={styles.fields} disabled={disabled || !onSubmit}>
        {fields.map((field) => {
          const { fieldId, type, label, required } = field;
          const id = `${prefix}-${fieldId}`;
          const controlId = `${id}-control`;
          const value = answers[fieldId];
          const selected = Array.isArray(value) ? value : [];
          const messages = messagesFor(fieldId);
          const accessibility = {
            "aria-invalid": messages.length > 0,
            "aria-describedby": messages.length ? `${id}-errors` : undefined,
          };
          const fieldLabel = (
            <>
              {label}
              {required && " (required)"}
            </>
          );
          return (
            <div key={fieldId} className={styles.field}>
              {type === "multi-select" ? (
                <fieldset className={styles.choices} {...accessibility}>
                  <legend>{fieldLabel}</legend>
                  {field.options.map((option, index) => (
                    <label key={option} className={styles.check}>
                      <input
                        type="checkbox"
                        name={fieldId}
                        id={`${id}-option-${index}`}
                        value={option}
                        checked={selected.includes(option)}
                        onChange={(event) => {
                          const next = event.target.checked
                            ? [...selected, option]
                            : selected.filter((item) => item !== option);
                          setAnswer(fieldId, next.length ? next : undefined);
                        }}
                      />
                      {option}
                    </label>
                  ))}
                </fieldset>
              ) : type === "checkbox" ? (
                <label htmlFor={controlId} className={styles.check}>
                  <input
                    id={controlId}
                    name={fieldId}
                    type="checkbox"
                    required={required}
                    checked={value === true}
                    onChange={(event) =>
                      setAnswer(fieldId, event.target.checked)
                    }
                    {...accessibility}
                  />
                  {fieldLabel}
                </label>
              ) : (
                <>
                  <label htmlFor={controlId}>{fieldLabel}</label>
                  {type === "long-text" ? (
                    <textarea
                      id={controlId}
                      name={fieldId}
                      required={required}
                      maxLength={LIMITS.maxLongTextLength}
                      rows={4}
                      value={typeof value === "string" ? value : ""}
                      onChange={(event) =>
                        setAnswer(fieldId, event.target.value || undefined)
                      }
                      {...accessibility}
                    />
                  ) : type === "single-select" ? (
                    <select
                      id={controlId}
                      name={fieldId}
                      required={required}
                      value={typeof value === "string" ? value : ""}
                      onChange={(event) =>
                        setAnswer(fieldId, event.target.value || undefined)
                      }
                      {...accessibility}
                    >
                      <option value="">Choose an option</option>
                      {field.options.map((option) => (
                        <option key={option} value={option}>
                          {option}
                        </option>
                      ))}
                    </select>
                  ) : type === "number" ? (
                    <input
                      id={controlId}
                      name={fieldId}
                      type="number"
                      required={required}
                      min={-LIMITS.maxAbsoluteNumber}
                      max={LIMITS.maxAbsoluteNumber}
                      step="any"
                      value={typeof value === "string" ? value : ""}
                      onChange={(event) =>
                        setAnswer(
                          fieldId,
                          event.target.validity.badInput
                            ? Number.NaN
                            : event.target.value || undefined,
                        )
                      }
                      {...accessibility}
                    />
                  ) : (
                    <input
                      id={controlId}
                      name={fieldId}
                      type="text"
                      required={required}
                      maxLength={LIMITS.maxShortTextLength}
                      value={typeof value === "string" ? value : ""}
                      onChange={(event) =>
                        setAnswer(fieldId, event.target.value || undefined)
                      }
                      {...accessibility}
                    />
                  )}
                </>
              )}
              {messages.length > 0 && (
                <p role="alert" id={`${id}-errors`} className={styles.error}>
                  {messages.join(" ")}
                </p>
              )}
            </div>
          );
        })}
        {messagesFor("_form").map((message) => (
          <p key={message} role="alert" className={styles.error}>
            {message}
          </p>
        ))}
        {onSubmit && (
          <Button type="submit" variant="primary">
            Register
          </Button>
        )}
      </fieldset>
    </form>
  );
}
