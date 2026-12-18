import { describe, expect, it } from "vitest";

import {
  canTransitionPulseQuiz,
  isPulseQuizEditable,
  PULSE_QUIZ_STATUSES,
  PULSE_STATUS_TRANSITIONS,
  pulseStatusPredecessors,
} from "@/lib/pulse/constants";
import {
  describePulseQuizUpdate,
  guardPulseQuizUpdate,
  pulseQuizSaveViolations,
} from "@/lib/pulse/lifecycle";

const EDITABLE = { status: { $in: ["draft", "scheduled"] } };

describe("status transitions (design doc §7.9)", () => {
  it("allows exactly L1–L12 (L8 and L9 share live -> interaction_locked)", () => {
    const allowed = PULSE_QUIZ_STATUSES.flatMap((from) =>
      PULSE_STATUS_TRANSITIONS[from].map((to) => `${from}->${to}`),
    );
    expect(allowed.sort()).toEqual([
      "cancelled->archived",
      "completed->archived",
      "draft->cancelled",
      "draft->scheduled",
      "interaction_locked->completed",
      "live->interaction_locked",
      "live->paused",
      "lobby_open->live",
      "paused->live",
      "scheduled->cancelled",
      "scheduled->lobby_open",
    ]);
  });

  it("opens the lobby only from scheduled and cancels only before it", () => {
    expect(canTransitionPulseQuiz("draft", "lobby_open")).toBe(false);
    expect(pulseStatusPredecessors("lobby_open")).toEqual(["scheduled"]);
    expect(pulseStatusPredecessors("cancelled")).toEqual([
      "draft",
      "scheduled",
    ]);
  });

  it("never leads back to an editable status, so the lock is permanent", () => {
    for (const from of PULSE_QUIZ_STATUSES.filter(
      (status) => !isPulseQuizEditable(status),
    ))
      for (const to of PULSE_STATUS_TRANSITIONS[from])
        expect(isPulseQuizEditable(to)).toBe(false);
    expect(pulseStatusPredecessors("draft")).toEqual([]);
    expect(pulseStatusPredecessors("scheduled")).toEqual(["draft"]);
  });
});

describe("describePulseQuizUpdate", () => {
  it("collects top-level paths from operators and plain fields", () => {
    const { paths, status } = describePulseQuizUpdate({
      title: "x",
      $set: { "settings.timer.overallEnabled": false },
      $inc: { deckVersion: 1 },
      $rename: { a: "slides" },
    });
    expect([...paths].sort()).toEqual([
      "a",
      "deckVersion",
      "settings",
      "slides",
      "title",
    ]);
    expect(status).toBeUndefined();
  });

  it("reads the status being set, and treats removal or junk as invalid", () => {
    expect(describePulseQuizUpdate({ $set: { status: "live" } }).status).toBe(
      "live",
    );
    expect(describePulseQuizUpdate({ status: "scheduled" }).status).toBe(
      "scheduled",
    );
    expect(
      describePulseQuizUpdate({ $unset: { status: 1 } }).status,
    ).toBeNull();
    expect(
      describePulseQuizUpdate({ $set: { status: "finished" } }).status,
    ).toBeNull();
  });
});

describe("guardPulseQuizUpdate", () => {
  const filter = { _id: "q1" };

  it("leaves unrelated writes alone", () => {
    expect(
      guardPulseQuizUpdate(filter, { $set: { "editorLock.token": "t" } }),
    ).toBe(filter);
    expect(
      guardPulseQuizUpdate(filter, {
        $set: { hostAssignments: [] },
        $addToSet: { coHostIds: "u" },
      }),
    ).toBe(filter);
  });

  it.each([
    [{ $set: { slides: [] } }],
    [{ $set: { "settings.reveal.showCorrectAnswer": true } }],
    [{ delivery: { mode: "host-paced" } }],
    [{ $unset: { registration: 1 } }],
    [{ $inc: { deckVersion: 1 } }],
    [{ $push: { slides: {} } }],
  ])("only lets %j apply before the lobby opens", (update) => {
    expect(guardPulseQuizUpdate(filter, update)).toEqual({
      $and: [filter, EDITABLE],
    });
  });

  it("treats pipeline updates as touching the locked configuration", () => {
    expect(guardPulseQuizUpdate(filter, [{ $set: { title: "x" } }])).toEqual({
      $and: [filter, EDITABLE],
    });
  });

  it("only lets a status change apply from an allowed predecessor", () => {
    expect(
      guardPulseQuizUpdate(filter, { $set: { status: "lobby_open" } }),
    ).toEqual({ $and: [filter, { status: { $in: ["scheduled"] } }] });
    expect(guardPulseQuizUpdate(filter, { $set: { status: "draft" } })).toEqual(
      { $and: [filter, { status: { $in: [] } }] },
    );
    expect(guardPulseQuizUpdate(filter, { $unset: { status: 1 } })).toEqual({
      $and: [filter, { status: { $in: [] } }],
    });
  });

  it("judges both rules against the status before the write", () => {
    // Opening the lobby and writing final configuration together is allowed from scheduled.
    expect(
      guardPulseQuizUpdate(filter, {
        $set: { status: "lobby_open", "settings.scoring.mode": "full" },
      }),
    ).toEqual({ $and: [filter, EDITABLE, { status: { $in: ["scheduled"] } }] });
  });

  it("keeps an existing status condition in the filter", () => {
    const fenced = { _id: "q1", status: "draft" };
    expect(guardPulseQuizUpdate(fenced, { $set: { slides: [] } })).toEqual({
      $and: [fenced, EDITABLE],
    });
  });
});

describe("pulseQuizSaveViolations", () => {
  it("accepts allowed transitions and edits before the lobby opens", () => {
    expect(
      pulseQuizSaveViolations({
        storedStatus: "draft",
        nextStatus: "scheduled",
        modifiedPaths: ["status", "settings"],
      }),
    ).toEqual({});
    expect(
      pulseQuizSaveViolations({
        storedStatus: "scheduled",
        nextStatus: "scheduled",
        modifiedPaths: ["slides"],
      }),
    ).toEqual({});
  });

  it("rejects illegal transitions", () => {
    expect(
      pulseQuizSaveViolations({
        storedStatus: "draft",
        nextStatus: "live",
        modifiedPaths: ["status"],
      }),
    ).toEqual({ status: "A quiz can't move from draft to live." });
    expect(
      pulseQuizSaveViolations({
        storedStatus: "completed",
        nextStatus: "draft",
        modifiedPaths: ["status"],
      }),
    ).toHaveProperty("status");
  });

  it("rejects deck and configuration edits once the lobby has opened", () => {
    const violations = pulseQuizSaveViolations({
      storedStatus: "lobby_open",
      nextStatus: "lobby_open",
      modifiedPaths: ["slides", "settings", "title", "hostAssignments"],
    });
    expect(Object.keys(violations).sort()).toEqual(["settings", "slides"]);
  });

  it("judges the lock by the stored status, so opening the lobby and editing together is allowed", () => {
    expect(
      pulseQuizSaveViolations({
        storedStatus: "scheduled",
        nextStatus: "lobby_open",
        modifiedPaths: ["status", "settings"],
      }),
    ).toEqual({});
  });
});
