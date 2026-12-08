import { describe, expect, it } from "vitest";

import { formatEventDate } from "@/lib/events/date";

describe("formatEventDate", () => {
  it("formats timed dates restored from the JSON cache", () => {
    expect(
      formatEventDate(
        "2026-06-01T14:30:00.000Z",
        "2026-06-01T16:30:00.000Z",
        false,
      ),
    ).toContain("8:00 pm");
  });

  it("displays the IST date when an all-day event starts on the previous UTC date", () => {
    expect(formatEventDate("2026-09-12T18:30:00Z")).toBe("13 September 2026");
  });

  it("does not throw when legacy cached data contains an invalid date", () => {
    expect(formatEventDate("not-a-date", undefined, false)).toBe(
      "Date unavailable",
    );
  });
});
