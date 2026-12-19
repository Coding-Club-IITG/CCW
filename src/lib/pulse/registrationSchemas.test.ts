import { describe, expect, it } from "vitest";

import { zodIssuesToFields } from "@/lib/api/result";
import { PULSE_REGISTRATION_LIMITS as LIMITS } from "@/lib/pulse/constants";
import { pulseRegistrationSchema } from "@/lib/pulse/deckSchemas";
import {
  pulseRegistrationAnswersSchema,
  pulseRegistrationFieldsSchema,
  type PulseRegistrationField,
} from "@/lib/pulse/registrationSchemas";

const short: PulseRegistrationField = {
  fieldId: "name-field",
  type: "short-text",
  label: "Team name",
  required: true,
  options: [],
};
const fields: PulseRegistrationField[] = [
  short,
  { ...short, fieldId: "bio", type: "long-text", required: false },
  { ...short, fieldId: "year", type: "number" },
  { ...short, fieldId: "track", type: "single-select", options: ["A", "B"] },
  { ...short, fieldId: "topics", type: "multi-select", options: ["A", "B"] },
  { ...short, fieldId: "consent", type: "checkbox" },
  { ...short, fieldId: "optional", type: "checkbox", required: false },
];
const valid = {
  "name-field": "Team",
  year: 0,
  track: "A",
  topics: ["B", "A"],
  consent: true,
};

describe("registration field definitions", () => {
  it("defaults legacy registration to no fields, and preserves field order and IDs", () => {
    expect(pulseRegistrationSchema.parse({}).fields).toEqual([]);
    expect(pulseRegistrationFieldsSchema.parse(fields)).toEqual(fields);
    expect(pulseRegistrationFieldsSchema.parse([...fields].reverse())).toEqual(
      [...fields].reverse(),
    );
  });

  it.each([
    [{ ...short, fieldId: "constructor" }, "0.fieldId"],
    [{ ...short, fieldId: "a.b" }, "0.fieldId"],
    [{ ...short, label: " " }, "0.label"],
    [{ ...short, label: "<b>Team</b>" }, "0.label"],
    [{ ...short, label: "x".repeat(LIMITS.maxLabelLength + 1) }, "0.label"],
    [{ ...short, required: "true" }, "0.required"],
    [{ ...short, type: "file" }, "0.type"],
    [{ ...short, type: "single-select", options: [] }, "0.options"],
    [{ ...short, type: "multi-select", options: ["A", " A "] }, "0.options.1"],
    [{ ...short, options: ["A"] }, "0.options"],
    [
      {
        ...short,
        type: "single-select",
        options: ["A", "<script>alert(1)</script>"],
      },
      "0.options.1",
    ],
    [
      {
        ...short,
        type: "single-select",
        options: ["A", "x".repeat(LIMITS.maxOptionLength + 1)],
      },
      "0.options.1",
    ],
    [
      {
        ...short,
        type: "single-select",
        options: Array.from(
          { length: LIMITS.maxOptions + 1 },
          (_, i) => `Option ${i}`,
        ),
      },
      "0.options",
    ],
    [{ ...short, defaultValue: "profile data" }, "0"],
  ])(
    "rejects invalid definition with a field-specific error",
    (field, path) => {
      const parsed = pulseRegistrationFieldsSchema.safeParse([field]);
      expect(parsed.success).toBe(false);
      if (!parsed.success)
        expect(zodIssuesToFields(parsed.error.issues)).toHaveProperty([path]);
    },
  );

  it("rejects duplicate IDs, excessive field counts and oversized definitions", () => {
    const duplicate = pulseRegistrationFieldsSchema.safeParse([short, short]);
    expect(duplicate.success).toBe(false);
    if (!duplicate.success)
      expect(zodIssuesToFields(duplicate.error.issues)).toHaveProperty([
        "1.fieldId",
      ]);
    expect(
      pulseRegistrationFieldsSchema.safeParse(
        Array.from({ length: LIMITS.maxFields + 1 }, (_, i) => ({
          ...short,
          fieldId: `field-${i}`,
        })),
      ).success,
    ).toBe(false);
    const large = Array.from({ length: LIMITS.maxFields }, (_, i) => ({
      ...short,
      fieldId: `field-${i}`,
      type: "multi-select",
      options: Array.from(
        { length: LIMITS.maxOptions },
        (_, j) => `${j}${"界".repeat(100)}`,
      ),
    }));
    const parsed = pulseRegistrationFieldsSchema.safeParse(large);
    expect(parsed.success).toBe(false);
    if (!parsed.success)
      expect(zodIssuesToFields(parsed.error.issues)._form).toContain(
        "The registration form is too large.",
      );
  });
});

describe("registration answers", () => {
  const schema = pulseRegistrationAnswersSchema(fields);

  it("accepts exactly configured fields, preserving zero, false and selected options", () => {
    expect(schema.parse(valid)).toEqual(valid);
    const withOptional = {
      ...valid,
      bio: "Hello\nworld, x < y",
      optional: false,
    };
    expect(schema.parse(withOptional)).toEqual(withOptional);
    expect(pulseRegistrationAnswersSchema([]).parse({})).toEqual({});
    expect(
      pulseRegistrationAnswersSchema([]).safeParse({
        email: "someone@iitg.ac.in",
      }).success,
    ).toBe(false);
  });

  it("rejects omitted required answers by their stable field IDs", () => {
    const missing = schema.safeParse({});
    expect(missing.success).toBe(false);
    if (!missing.success)
      expect(Object.keys(zodIssuesToFields(missing.error.issues))).toEqual([
        "name-field",
        "year",
        "track",
        "topics",
        "consent",
      ]);
  });

  it.each([
    ["name-field", " "],
    ["name-field", "<img src=x onerror=alert(1)>"],
    ["name-field", "javascript:alert(1)"],
    ["name-field", "data:text/html,<script>"],
    ["name-field", "x".repeat(LIMITS.maxShortTextLength + 1)],
    ["name-field", { nested: "value" }],
    ["name-field", ["value"]],
    ["bio", "x".repeat(LIMITS.maxLongTextLength + 1)],
    ["bio", null],
    ["year", "3"],
    ["year", Infinity],
    ["year", NaN],
    ["year", LIMITS.maxAbsoluteNumber + 1],
    ["year", -LIMITS.maxAbsoluteNumber - 1],
    ["track", "C"],
    ["track", ["A"]],
    ["topics", "A"],
    ["topics", []],
    ["topics", ["A", "A"]],
    ["topics", ["A", "C"]],
    ["topics", [["A"]]],
    ["consent", false],
    ["consent", "true"],
    ["optional", 1],
    ["email", "someone@iitg.ac.in"],
  ])("rejects invalid answer for %s", (field, value) => {
    const parsed = schema.safeParse({ ...valid, [field]: value });
    expect(parsed.success).toBe(false);
    if (!parsed.success)
      expect(parsed.error.issues.some((issue) => issue.path[0] === field)).toBe(
        true,
      );
  });

  it("rejects unknown prototype keys, arrays and oversized UTF-8 payloads", () => {
    expect(
      schema.safeParse(JSON.parse('{"__proto__":{"polluted":true}}')).success,
    ).toBe(false);
    expect(schema.safeParse([]).success).toBe(false);
    expect(schema.safeParse(null).success).toBe(false);
    const many = Array.from({ length: 5 }, (_, i) => ({
      ...short,
      type: "long-text" as const,
      fieldId: `long-${i}`,
    }));
    const responses = Object.fromEntries(
      many.map((field) => [
        field.fieldId,
        "界".repeat(LIMITS.maxLongTextLength),
      ]),
    );
    const parsed = pulseRegistrationAnswersSchema(many).safeParse(responses);
    expect(parsed.success).toBe(false);
    if (!parsed.success)
      expect(zodIssuesToFields(parsed.error.issues)._form).toContain(
        "Registration answers are too large.",
      );
  });
});
