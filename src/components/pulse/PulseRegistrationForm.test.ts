import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";

import { type PulseRegistrationField } from "@/lib/pulse/registrationSchemas";
import { defaultPulseConfig } from "@/lib/pulse/deckSchemas";
import PulseRegistrationForm from "./PulseRegistrationForm";
import PulseSettingsPanel from "./editor/PulseSettingsPanel";

const field = (
  fieldId: string,
  type: PulseRegistrationField["type"],
  label: string,
  options: string[] = [],
): PulseRegistrationField => ({
  fieldId,
  type,
  label,
  required: true,
  options,
});

describe("Pulse host registration editor", () => {
  it("shows configured field controls, option errors and locks them in read-only mode", () => {
    const config = defaultPulseConfig();
    const markup = renderToStaticMarkup(
      createElement(PulseSettingsPanel, {
        ...config,
        registration: {
          ...config.registration,
          fields: [
            field("first", "single-select", "Track", ["Web", "Systems"]),
            field("second", "checkbox", "Consent"),
          ],
        },
        slides: [],
        readOnly: true,
        onChange: vi.fn(),
        errors: { "registration.fields.0.options.0": ["Option error"] },
      }),
    );
    expect(markup).toMatch(
      /<fieldset[^>]*disabled[^>]*><legend>Registration<\/legend>/,
    );
    expect(markup).toContain('value="Track"');
    expect(markup).toContain('value="Consent"');
    expect(markup.indexOf('value="Track"')).toBeLessThan(
      markup.indexOf('value="Consent"'),
    );
    expect(markup).toContain('value="Web"');
    expect(markup).toContain("Option error");
    expect(markup).toContain("Add registration field");
    expect(markup).toContain('aria-label="Move field 2 up"');
    expect(markup).toContain('aria-label="Remove field 1"');
  });
});

describe("Pulse participant registration form", () => {
  it("renders each configured type and label in order, with no profile fields", () => {
    const fields = [
      field("short", "short-text", "Team name"),
      field("long", "long-text", "Team introduction"),
      field("number", "number", "Team size"),
      field("single", "single-select", "Track", ["Web", "Systems"]),
      field("multi", "multi-select", "Topics", ["Math", "Logic"]),
      field("consent", "checkbox", "I agree"),
    ];
    const markup = renderToStaticMarkup(
      createElement(PulseRegistrationForm, {
        fields,
        onSubmit: vi.fn(),
        errors: { number: ["Enter a valid number."] },
      }),
    );
    expect(fields.map(({ label }) => markup.indexOf(label))).toEqual(
      fields.map(({ label }) => markup.indexOf(label)).sort((a, b) => a - b),
    );
    for (const { label, fieldId } of fields) {
      expect(markup).toContain(label);
      expect(markup).toContain(`name="${fieldId}"`);
    }
    expect(markup).toContain('type="text"');
    expect(markup).toContain("<textarea");
    expect(markup).toContain('type="number"');
    expect(markup).toContain("<select");
    expect(markup.match(/type="checkbox"/g)).toHaveLength(3);
    expect(markup).toContain("Enter a valid number.");
    expect(markup).not.toContain('name="email"');
    expect(markup).not.toContain('name="name"');
  });

  it("renders only a submit action for an empty registration schema", () => {
    const markup = renderToStaticMarkup(
      createElement(PulseRegistrationForm, { fields: [], onSubmit: vi.fn() }),
    );
    expect(markup).not.toMatch(/<(input|textarea|select)\b/);
    expect(markup).toContain("Register");
  });

  it("keeps control, option and error IDs unique for overlapping field IDs", () => {
    const markup = renderToStaticMarkup(
      createElement(PulseRegistrationForm, {
        fields: [
          field("track", "multi-select", "Tracks", ["Web", "Systems"]),
          field("track-0", "short-text", "First preference"),
          field("track-errors", "checkbox", "Consent"),
        ],
        onSubmit: vi.fn(),
        errors: { track: ["Choose an option."] },
      }),
    );
    const ids = [...markup.matchAll(/\sid="([^"]+)"/g)].map(
      (match) => match[1],
    );
    const references = [
      ...markup.matchAll(/\s(?:for|aria-describedby)="([^"]+)"/g),
    ].map((match) => match[1]);
    expect(new Set(ids).size).toBe(ids.length);
    expect(references.length).toBeGreaterThan(0);
    expect(references.every((id) => ids.includes(id))).toBe(true);
  });

  it("renders read-only fields until the registration submission callback is connected", () => {
    const markup = renderToStaticMarkup(
      createElement(PulseRegistrationForm, {
        fields: [field("team", "short-text", "Team name")],
      }),
    );
    expect(markup).toContain('name="team"');
    expect(markup).toMatch(/<fieldset[^>]*disabled/);
    expect(markup).not.toContain('type="submit"');
  });
});
