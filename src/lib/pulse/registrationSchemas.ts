import { z } from "zod";

import {
  PULSE_REGISTRATION_FIELD_TYPES,
  PULSE_REGISTRATION_LIMITS as LIMITS,
  type PulseRegistrationFieldType,
} from "@/lib/pulse/constants";

export const isRegistrationChoice = (type: PulseRegistrationFieldType) =>
  type === "single-select" || type === "multi-select";

const isFieldId = (id: string) =>
  /^[a-zA-Z0-9][a-zA-Z0-9_-]{0,63}$/.test(id) &&
  !(id in Object.prototype) &&
  id !== "prototype";

// Registration is plain text, including labels and options. Render it as text
// throughout; reject markup and executable URL schemes at the input boundary.
const markupOrScript =
  /<(?:\/?[a-z][^>]*>|[!?])|(?:javascript|vbscript)\s*:|data\s*:\s*text\/html/i;
const plainText = (max: number) =>
  z
    .string()
    .max(max, `Use at most ${max} characters.`)
    .refine((value) => value.trim().length > 0, "Enter some text.")
    .refine(
      (value) => !markupOrScript.test(value),
      "HTML and scripts are not allowed.",
    );

const jsonBytes = (value: unknown) =>
  new TextEncoder().encode(JSON.stringify(value)).length;

export const pulseRegistrationFieldSchema = z
  .strictObject({
    fieldId: z.string().refine(isFieldId, "Invalid registration field ID."),
    type: z.enum(PULSE_REGISTRATION_FIELD_TYPES),
    label: plainText(LIMITS.maxLabelLength),
    required: z.boolean(),
    options: z
      .array(plainText(LIMITS.maxOptionLength))
      .max(LIMITS.maxOptions)
      .default([]),
  })
  .superRefine((field, ctx) => {
    if (isRegistrationChoice(field.type)) {
      if (field.options.length < 2)
        ctx.addIssue({
          code: "custom",
          path: ["options"],
          message: "Add at least two options.",
        });
      const seen = new Set<string>();
      field.options.forEach((option, index) => {
        const label = option.trim();
        if (seen.has(label))
          ctx.addIssue({
            code: "custom",
            path: ["options", index],
            message: "Options must be unique.",
          });
        seen.add(label);
      });
    } else if (field.options.length) {
      ctx.addIssue({
        code: "custom",
        path: ["options"],
        message: "Only select fields can have options.",
      });
    }
  });

export type PulseRegistrationField = z.output<
  typeof pulseRegistrationFieldSchema
>;

export const pulseRegistrationFieldsSchema = z
  .array(pulseRegistrationFieldSchema)
  .max(LIMITS.maxFields)
  .superRefine((fields, ctx) => {
    const seen = new Set<string>();
    fields.forEach((field, index) => {
      if (seen.has(field.fieldId))
        ctx.addIssue({
          code: "custom",
          path: [index, "fieldId"],
          message: "Field IDs must be unique.",
        });
      seen.add(field.fieldId);
    });
    if (jsonBytes(fields) > LIMITS.maxDefinitionBytes)
      ctx.addIssue({
        code: "custom",
        message: "The registration form is too large.",
      });
  });

export type PulseRegistrationAnswer = string | number | boolean | string[];
export type PulseRegistrationAnswers = Record<string, PulseRegistrationAnswer>;

function answerSchema(
  field: PulseRegistrationField,
): z.ZodType<PulseRegistrationAnswer> {
  switch (field.type) {
    case "short-text":
      return plainText(LIMITS.maxShortTextLength);
    case "long-text":
      return plainText(LIMITS.maxLongTextLength);
    case "number":
      return z
        .number()
        .min(-LIMITS.maxAbsoluteNumber)
        .max(LIMITS.maxAbsoluteNumber);
    case "single-select":
      return z
        .string()
        .refine(
          (value) => field.options.includes(value),
          "Choose a configured option.",
        );
    case "multi-select":
      return z
        .array(
          z
            .string()
            .refine(
              (value) => field.options.includes(value),
              "Choose a configured option.",
            ),
        )
        .min(field.required ? 1 : 0, "Choose at least one option.")
        .max(field.options.length)
        .refine(
          (values) => new Set(values).size === values.length,
          "Select each option only once.",
        );
    case "checkbox":
      return field.required
        ? z.literal(true, "This checkbox must be checked.")
        : z.boolean();
  }
}

/** Validate submitted answers against the quiz's stored, frozen field definitions. */
export function pulseRegistrationAnswersSchema(
  fields: readonly PulseRegistrationField[],
) {
  const definitions = pulseRegistrationFieldsSchema.parse(fields);
  const shape = Object.fromEntries(
    definitions.map((field) => {
      const schema = answerSchema(field);
      return [field.fieldId, field.required ? schema : schema.optional()];
    }),
  );
  const known = new Set(definitions.map((field) => field.fieldId));
  return z
    .custom<Record<string, unknown>>(
      (value) =>
        value !== null &&
        typeof value === "object" &&
        (Object.getPrototypeOf(value) === Object.prototype ||
          Object.getPrototypeOf(value) === null),
      "Registration answers must be an object.",
    )
    .superRefine((value, ctx) => {
      for (const key of Object.keys(value)) {
        if (!known.has(key))
          ctx.addIssue({
            code: "custom",
            path: isFieldId(key) ? [key] : [],
            message: "Unknown registration field.",
          });
      }
    })
    .pipe(z.strictObject(shape))
    .superRefine((answers, ctx) => {
      if (jsonBytes(answers) > LIMITS.maxAnswerBytes)
        ctx.addIssue({
          code: "custom",
          message: "Registration answers are too large.",
        });
    })
    .transform((answers): PulseRegistrationAnswers =>
      Object.fromEntries(
        Object.entries(answers).filter(
          (entry): entry is [string, PulseRegistrationAnswer] =>
            entry[1] !== undefined,
        ),
      ),
    );
}
