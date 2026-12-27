import { describe, expect, it } from "vitest";

import { PULSE_DISPLAY_NAME_MAX_LENGTH } from "@/lib/pulse/constants";
import { participantDisplayName } from "@/lib/pulse/participantRegistration";

describe("participantDisplayName", () => {
  it("collapses whitespace and trims", () => {
    expect(participantDisplayName("  Ansh \n  Kumar ")).toBe("Ansh Kumar");
  });

  it("caps the length without leaving half a surrogate pair", () => {
    const name = `${"a".repeat(PULSE_DISPLAY_NAME_MAX_LENGTH - 1)}😀`;
    const result = participantDisplayName(name);
    expect(result).toBe("a".repeat(PULSE_DISPLAY_NAME_MAX_LENGTH - 1));
    expect(result.length).toBeLessThanOrEqual(PULSE_DISPLAY_NAME_MAX_LENGTH);
  });

  it("falls back when the name is blank", () => {
    expect(participantDisplayName("   ")).toBe("Participant");
  });
});
