import { describe, expect, it } from "vitest";
import { PULSE_QUIZ_STATUSES } from "@/lib/pulse/constants";
import {
  PULSE_ACCESS_ENDED_MESSAGE,
  resolvePulseEntry,
} from "@/lib/pulse/roomLookup";

const join = {
  status: "lobby_open" as const,
  registration: { maxParticipants: 2 },
  participantCount: 1,
};
const registered = { registration: "registered" };

describe("participant entry routing", () => {
  it.each(["draft", "scheduled"] as const)(
    "waits in %s even at capacity",
    (status) => {
      expect(
        resolvePulseEntry({ ...join, status, participantCount: 2 }),
      ).toEqual({ ok: true, data: "pre_lobby" });
    },
  );
  it.each(["completed", "cancelled", "archived"] as const)(
    "closes %s",
    (status) => {
      expect(resolvePulseEntry({ ...join, status }, registered)).toMatchObject({
        ok: false,
        error: { message: "This quiz has ended" },
      });
    },
  );
  it.each(PULSE_QUIZ_STATUSES)("denies blocked identity in %s", (status) => {
    expect(
      resolvePulseEntry({ ...join, status }, { ...registered, blocked: true }),
    ).toMatchObject({
      ok: false,
      error: { message: PULSE_ACCESS_ENDED_MESSAGE },
    });
  });
  it("uses capacity only for new registrations", () => {
    expect(resolvePulseEntry(join)).toEqual({ ok: true, data: "registration" });
    const full = { ...join, participantCount: 2 };
    expect(resolvePulseEntry(full)).toMatchObject({
      ok: false,
      error: { message: "This quiz is full" },
    });
    expect(resolvePulseEntry(full, registered)).toEqual({
      ok: true,
      data: "waiting",
    });
    expect(
      resolvePulseEntry(full, { ...registered, removed: true }),
    ).toMatchObject({ ok: false, error: { message: "This quiz is full" } });
  });
  it.each(["live", "paused", "interaction_locked"] as const)(
    "routes existing participants in %s",
    (status) => {
      const quiz = { ...join, status, participantCount: 2 };
      expect(resolvePulseEntry(quiz, registered)).toEqual({
        ok: true,
        data: status,
      });
      expect(resolvePulseEntry(quiz)).toMatchObject({
        ok: false,
        error: { message: "This quiz has started and registration is closed" },
      });
    },
  );
  it("permits late entry only when live and explicitly allowed", () => {
    const quiz = {
      ...join,
      status: "live" as const,
      registration: { maxParticipants: 2, allowLateJoin: true },
    };
    expect(resolvePulseEntry(quiz)).toEqual({ ok: true, data: "registration" });
    expect(resolvePulseEntry({ ...quiz, status: "paused" })).toMatchObject({
      ok: false,
      error: { code: "CONFLICT" },
    });
    expect(resolvePulseEntry({ ...quiz, participantCount: 2 })).toMatchObject({
      ok: false,
      error: { message: "This quiz is full" },
    });
  });
});
