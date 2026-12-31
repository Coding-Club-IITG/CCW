import { describe, expect, it } from "vitest";

import {
  clockRemainingMs,
  hasExpiredLocally,
  describeCountdown,
  formatCountdown,
  readCountdown,
} from "@/lib/pulse/live/countdown";
import {
  hostActionCommand,
  hostActionStates,
  nextSlideId,
  type PulseHostContext,
} from "@/lib/pulse/live/hostControls";
import { optionLabel, readPulseLiveView } from "@/lib/pulse/live/liveView";
import {
  INITIAL_PULSE_CLIENT_STATE,
  type PulseClientState,
} from "@/lib/pulse/realtime/clientStore";

function state(
  view: Record<string, unknown>,
  overrides: Partial<PulseClientState> = {},
): PulseClientState {
  return {
    ...INITIAL_PULSE_CLIENT_STATE,
    quizId: "q",
    status: "synchronized",
    role: "participant",
    lastReceivedVersion: 7,
    quiz: { status: "live" },
    view,
    ...overrides,
  };
}

const question = {
  slideId: "q1",
  prompt: "Pick one",
  options: ["A", "B"],
  answerRevealed: false,
};

const runningTimer = {
  generation: 2,
  slideId: "q1",
  paused: false,
  questionLocked: false,
  overallLocked: false,
  question: {
    durationMs: 20_000,
    deadlineAt: 50_000,
    remainingMs: null,
    ended: false,
  },
  overall: null,
};

describe("readPulseLiveView", () => {
  it("reads the projected fields and defaults the rest", () => {
    const view = readPulseLiveView(
      state({
        question,
        activeSlideId: "q1",
        aggregates: { participantCount: 4 },
      }),
    );
    expect(view).toMatchObject({
      connected: true,
      status: "live",
      version: 7,
      activeSlideId: "q1",
      participantCount: 4,
      displayMode: "full-prompt",
      responsesOpen: true,
      timer: null,
      rankings: null,
    });
    expect(view.question).toEqual({
      ...question,
      multipleAnswers: false,
      correctOptions: null,
    });
  });

  it("drops fields it cannot read instead of failing", () => {
    const view = readPulseLiveView(
      state({
        question: { prompt: 3 },
        timer: "soon",
        results: { rankings: [{ rank: 0 }] },
        displayMode: "hologram",
      }),
    );
    expect(view.question).toBeNull();
    expect(view.timer).toBeNull();
    expect(view.rankings).toBeNull();
    expect(view.displayMode).toBe("full-prompt");
    expect(view.responsesOpen).toBe(false);
  });

  it("closes responses for locks, ended clocks, reveals and other statuses", () => {
    const open = (view: Record<string, unknown>, status = "live") =>
      readPulseLiveView(state(view, { quiz: { status: status as "live" } }))
        .responsesOpen;
    expect(open({ question, timer: runningTimer })).toBe(true);
    expect(
      open({ question, timer: { ...runningTimer, questionLocked: true } }),
    ).toBe(false);
    expect(
      open({ question, timer: { ...runningTimer, overallLocked: true } }),
    ).toBe(false);
    expect(
      open({
        question,
        timer: {
          ...runningTimer,
          question: { ...runningTimer.question, ended: true },
        },
      }),
    ).toBe(false);
    // A lock that belongs to another slide does not close this one.
    expect(
      open({
        question,
        timer: { ...runningTimer, slideId: "q0", questionLocked: true },
      }),
    ).toBe(true);
    expect(open({ question, responsesOpen: false })).toBe(false);
    expect(open({ question: { ...question, answerRevealed: true } })).toBe(
      false,
    );
    expect(open({ question }, "paused")).toBe(false);
  });

  it("reads the participant's own response, falling back to the 4.2 selection", () => {
    const withResponse = readPulseLiveView(
      state({
        question,
        self: {
          displayName: "Ishaan#1",
          score: 100,
          response: {
            slideId: "q1",
            selectedOptions: [1],
            revision: 2,
            locked: false,
            editable: true,
          },
        },
      }),
    );
    expect(withResponse.self).toMatchObject({
      displayName: "Ishaan#1",
      score: 100,
      response: { selectedOptions: [1], revision: 2, editable: true },
    });
    const legacy = readPulseLiveView(
      state({ question, self: { selectedOptions: [0] } }),
    );
    expect(legacy.self?.response).toMatchObject({
      slideId: "q1",
      selectedOptions: [0],
      locked: true,
    });
  });

  it("labels options with letters", () => {
    expect([0, 1, 25, 26].map(optionLabel)).toEqual(["A", "B", "Z", "27"]);
  });
});

describe("Pulse countdown", () => {
  const clock = runningTimer.question;

  it("counts down from the server deadline, corrected for clock offset", () => {
    expect(clockRemainingMs(clock, 40_000, 0)).toBe(10_000);
    // The device clock is 2 s behind the server.
    expect(clockRemainingMs(clock, 38_000, 2_000)).toBe(10_000);
    expect(clockRemainingMs(clock, 60_000, 0)).toBe(0);
  });

  it("freezes while paused and shows zero once ended", () => {
    const paused = { ...clock, deadlineAt: null, remainingMs: 12_000 };
    expect(clockRemainingMs(paused, 0, 0)).toBe(12_000);
    expect(clockRemainingMs(paused, 999_999, 0)).toBe(12_000);
    expect(clockRemainingMs({ ...clock, ended: true }, 0, 0)).toBe(0);
    expect(clockRemainingMs(null, 0, 0)).toBeNull();
  });

  it("ignores a question clock for another slide", () => {
    expect(readCountdown(runningTimer, "q2", 40_000, 0).questionMs).toBeNull();
    expect(readCountdown(runningTimer, "q1", 40_000, 0).questionMs).toBe(
      10_000,
    );
    expect(readCountdown(null, "q1", 0, 0)).toEqual({
      questionMs: null,
      overallMs: null,
      paused: false,
    });
  });

  it("reports local expiry only when a running clock reaches zero", () => {
    expect(hasExpiredLocally(runningTimer, "q1", 49_999, 0)).toBe(false);
    expect(hasExpiredLocally(runningTimer, "q1", 50_000, 0)).toBe(true);
    // The device clock is behind; the server deadline has passed.
    expect(hasExpiredLocally(runningTimer, "q1", 49_000, 1_000)).toBe(true);
    const paused = {
      ...runningTimer,
      paused: true,
      question: {
        ...runningTimer.question,
        deadlineAt: null,
        remainingMs: 5_000,
      },
    };
    expect(hasExpiredLocally(paused, "q1", 999_999, 0)).toBe(false);
    expect(hasExpiredLocally(runningTimer, "q2", 60_000, 0)).toBe(false);
    expect(hasExpiredLocally(null, "q1", 60_000, 0)).toBe(false);
  });

  it("formats for display and for screen readers", () => {
    expect(formatCountdown(12_000)).toBe("0:12");
    expect(formatCountdown(11_001)).toBe("0:12");
    expect(formatCountdown(0)).toBe("0:00");
    expect(formatCountdown(3_725_000)).toBe("1:02:05");
    expect(describeCountdown(65_000)).toBe("1 minute 5 seconds");
    expect(describeCountdown(0)).toBe("0 seconds");
  });
});

describe("Pulse host controls", () => {
  const presenter = (status: string, extra: Record<string, unknown> = {}) =>
    readPulseLiveView(
      state(
        {
          question,
          activeSlideId: "q1",
          connectionId: "c1",
          ownershipId: "o1",
          activePresenterId: "h1",
          ...extra,
        },
        { role: "presenter", quiz: { status: status as "live" } },
      ),
    );
  const context: PulseHostContext = {
    nextSlideId: "q2",
    activeSlideClosed: false,
    pending: null,
    handoffTargetId: null,
  };
  const enabled = (status: string, ctx = context, extra = {}) =>
    Object.entries(hostActionStates(presenter(status, extra), ctx))
      .filter(([, value]) => value.enabled)
      .map(([action]) => action)
      .sort();

  it("enables the actions each status allows", () => {
    expect(enabled("lobby_open")).toEqual(["release", "start"]);
    expect(enabled("live")).toEqual(
      [
        "close_responses",
        "lock_interaction",
        "next",
        "pause",
        "release",
        "reveal_ranking",
      ].sort(),
    );
    expect(enabled("paused")).toEqual(["release", "resume"]);
    expect(enabled("live", { ...context, activeSlideClosed: true })).toEqual(
      [
        "lock_interaction",
        "next",
        "pause",
        "release",
        "reveal_answer",
        "reveal_results",
        "reveal_ranking",
      ].sort(),
    );
    expect(enabled("interaction_locked")).toEqual(
      [
        "complete",
        "release",
        "reveal_answer",
        "reveal_ranking",
        "reveal_results",
      ].sort(),
    );
    expect(enabled("completed")).toEqual([]);
  });

  it("disables everything while an action is pending or disconnected", () => {
    expect(enabled("live", { ...context, pending: "pause" })).toEqual([]);
    const offline = readPulseLiveView(
      state(
        { connectionId: "c1", ownershipId: "o1" },
        { role: "presenter", status: "reconnecting" },
      ),
    );
    expect(hostActionStates(offline, context).pause.reason).toBe(
      "Waiting for the connection.",
    );
  });

  it("offers claim only when nobody is presenting", () => {
    const host = (activePresenterId: string | null) =>
      readPulseLiveView(
        state(
          { connectionId: "c2", activePresenterId },
          { role: "host", quiz: { status: "live" } },
        ),
      );
    expect(hostActionStates(host(null), context).claim.enabled).toBe(true);
    expect(hostActionStates(host("h1"), context).claim.reason).toBe(
      "Another host is presenting.",
    );
    expect(hostActionStates(host(null), context).pause.reason).toBe(
      "Claim control first.",
    );
  });

  it("builds 5.1 commands with the control fields", () => {
    const view = presenter("live");
    expect(hostActionCommand("next", view, context)).toEqual({
      command: "presenter.navigate",
      payload: { connectionId: "c1", ownershipId: "o1", slideId: "q2" },
    });
    expect(
      hostActionCommand("lock_interaction", view, context)?.payload.scope,
    ).toBe("quiz");
    expect(
      hostActionCommand("reveal_results", view, context)?.payload.kind,
    ).toBe("results");
    expect(
      hostActionCommand("handoff", view, { ...context, handoffTargetId: "h2" }),
    ).toMatchObject({
      command: "presenter.handoff",
      payload: { targetHostId: "h2" },
    });
    expect(hostActionCommand("claim", view, context)).toEqual({
      command: "presenter.claim",
      payload: { connectionId: "c1" },
    });
  });

  it("finds the next slide from the server order, else the deck order", () => {
    expect(
      nextSlideId({ activeSlideId: "b", slideOrder: null }, ["a", "b", "c"]),
    ).toBe("c");
    expect(
      nextSlideId({ activeSlideId: "b", slideOrder: ["b", "a"] }, [
        "a",
        "b",
        "c",
      ]),
    ).toBe("a");
    expect(
      nextSlideId({ activeSlideId: "c", slideOrder: null }, ["a", "b", "c"]),
    ).toBeNull();
  });
});
