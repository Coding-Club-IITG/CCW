import { describe, expect, it } from "vitest";

import {
  answerPhase,
  beginAutoRetry,
  beginSubmit,
  EMPTY_ANSWER_STATE,
  PULSE_ANSWER_MAX_AUTO_RETRIES,
  receiveAck,
  shownSelection,
  submitBlocker,
  syncAnswer,
  toggleOption,
  type PulseAnswerState,
} from "@/lib/pulse/live/answerController";
import type { PulseLiveResponse } from "@/lib/pulse/live/liveView";
import {
  makePulseRealtimeError,
  type PulseAck,
  type PulseRealtimeErrorCode,
} from "@/lib/pulse/realtime/protocol";

const open = { connected: true, responsesOpen: true };

function okAck(key: string, result: Record<string, unknown>): PulseAck {
  return {
    type: "pulse.ack",
    ok: true,
    requestId: "r",
    idempotencyKey: key,
    command: "participant.submit",
    serverTime: "2026-12-30T10:00:00.000Z",
    replayed: false,
    result,
  };
}

function failAck(key: string, code: string, retryable: boolean): PulseAck {
  return {
    type: "pulse.ack",
    ok: false,
    requestId: "r",
    idempotencyKey: key,
    command: "participant.submit",
    serverTime: "2026-12-30T10:00:00.000Z",
    replayed: false,
    error: makePulseRealtimeError(code as PulseRealtimeErrorCode, "no", {
      retryable,
    }),
  };
}

function onSlide(slideId = "q1", response: PulseLiveResponse | null = null) {
  return syncAnswer(EMPTY_ANSWER_STATE, slideId, response);
}

function submit(state: PulseAnswerState, key: string) {
  const started = beginSubmit(state, open, key);
  if (!started) throw new Error("submit was blocked");
  return started;
}

describe("Pulse participant answer controller", () => {
  it("never marks a selection accepted before the server confirms it", () => {
    const draft = toggleOption(onSlide(), 2, false);
    expect(answerPhase(draft, true)).toBe("draft");
    const { state, attempt } = submit(draft, "k1");
    expect(answerPhase(state, true)).toBe("sending");
    expect(state.accepted).toBeNull();
    expect(attempt.payload).toEqual({
      slideId: "q1",
      selectedOptions: [2],
      baseRevision: 0,
    });

    const accepted = receiveAck(
      state,
      attempt,
      okAck("k1", {
        revision: 1,
        selectedOptions: [2],
        locked: false,
        editable: true,
      }),
    );
    expect(accepted.accepted).toMatchObject({
      selectedOptions: [2],
      revision: 1,
    });
    expect(answerPhase(accepted, true)).toBe("editable");
  });

  it("reuses the key after a lost reply and uses a new key for an edit", () => {
    const first = submit(toggleOption(onSlide(), 1, false), "k1");
    const lost = receiveAck(
      first.state,
      first.attempt,
      failAck("k1", "PULSE_REALTIME_UNAVAILABLE", true),
    );
    expect(answerPhase(lost, true)).toBe("unconfirmed");
    expect(lost.accepted).toBeNull();

    const retry = submit(lost, "k-new");
    expect(retry.attempt.key).toBe("k1");
    expect(retry.attempt.payload.selectedOptions).toEqual([1]);

    // Changing the selection is a deliberate new attempt.
    const edited = submit(toggleOption(lost, 3, false), "k2");
    expect(edited.attempt.key).toBe("k2");
    expect(edited.attempt.payload.selectedOptions).toEqual([3]);
  });

  it("uses a new key and the accepted revision for an edit after acceptance", () => {
    const first = submit(toggleOption(onSlide(), 0, false), "k1");
    const accepted = receiveAck(
      first.state,
      first.attempt,
      okAck("k1", {
        revision: 1,
        selectedOptions: [0],
        editable: true,
        locked: false,
      }),
    );
    const edit = submit(toggleOption(accepted, 2, false), "k2");
    expect(edit.attempt).toMatchObject({
      key: "k2",
      payload: { selectedOptions: [2], baseRevision: 1 },
    });
    // The accepted answer stays shown separately from the unsent edit.
    const withDraft = toggleOption(accepted, 3, false);
    expect(withDraft.accepted?.selectedOptions).toEqual([0]);
    expect(shownSelection(withDraft)).toEqual([3]);
  });

  it("ignores late replies from an earlier slide", () => {
    const first = submit(toggleOption(onSlide("q1"), 1, false), "k1");
    const moved = syncAnswer(first.state, "q2", null);
    expect(moved).toMatchObject({
      slideId: "q2",
      draft: null,
      attempt: null,
      accepted: null,
    });
    const late = receiveAck(
      moved,
      first.attempt,
      okAck("k1", { revision: 1, selectedOptions: [1], locked: true }),
    );
    expect(late).toBe(moved);
  });

  it("clears stale drafts on a slide change", () => {
    const draft = toggleOption(onSlide("q1"), 1, false);
    const next = syncAnswer(draft, "q2", null);
    expect(next.draft).toBeNull();
    expect(shownSelection(next)).toEqual([]);
  });

  it("keeps the selection unsent after a definite rejection", () => {
    const first = submit(toggleOption(onSlide(), 1, false), "k1");
    const rejected = receiveAck(
      first.state,
      first.attempt,
      failAck("k1", "PULSE_DEADLINE_EXPIRED", false),
    );
    expect(rejected.attempt).toBeNull();
    expect(rejected.accepted).toBeNull();
    expect(rejected.draft).toEqual([1]);
    expect(answerPhase(rejected, true)).toBe("rejected");
  });

  it("treats a pause rejection as retryable with the same key", () => {
    const first = submit(toggleOption(onSlide(), 1, false), "k1");
    const paused = receiveAck(
      first.state,
      first.attempt,
      failAck("k1", "PULSE_QUIZ_PAUSED", true),
    );
    expect(paused.attempt?.phase).toBe("unconfirmed");
    expect(
      beginAutoRetry(paused, { connected: true, responsesOpen: false }),
    ).toBeNull();
    const retried = beginAutoRetry(paused, open);
    expect(retried?.attempt.key).toBe("k1");
  });

  it("auto-retries only sent attempts, a bounded number of times", () => {
    const draftOnly = toggleOption(onSlide(), 1, false);
    expect(beginAutoRetry(draftOnly, open)).toBeNull();

    let state = submit(toggleOption(onSlide(), 1, false), "k1").state;
    for (let i = 0; i < PULSE_ANSWER_MAX_AUTO_RETRIES; i++) {
      state = receiveAck(
        state,
        state.attempt!,
        failAck("k1", "PULSE_REALTIME_UNAVAILABLE", true),
      );
      const retry = beginAutoRetry(state, open);
      expect(retry?.attempt.key).toBe("k1");
      state = retry!.state;
    }
    state = receiveAck(
      state,
      state.attempt!,
      failAck("k1", "PULSE_REALTIME_UNAVAILABLE", true),
    );
    expect(beginAutoRetry(state, open)).toBeNull();
  });

  it("blocks submission when closed, disconnected, pending or locked", () => {
    const draft = toggleOption(onSlide(), 1, false);
    expect(
      submitBlocker(draft, { connected: true, responsesOpen: false }),
    ).toMatch(/closed/);
    expect(
      submitBlocker(draft, { connected: false, responsesOpen: true }),
    ).toMatch(/connection/);
    expect(
      beginSubmit(draft, { connected: true, responsesOpen: false }, "k"),
    ).toBeNull();
    const sending = submit(draft, "k1").state;
    expect(submitBlocker(sending, open)).toMatch(/Sending/);
    expect(beginSubmit(sending, open, "k2")).toBeNull();

    const locked = syncAnswer(EMPTY_ANSWER_STATE, "q1", {
      slideId: "q1",
      selectedOptions: [1],
      revision: 1,
      locked: true,
      editable: false,
    });
    expect(submitBlocker(toggleOption(locked, 2, false), open)).toMatch(
      /locked/,
    );
    expect(answerPhase(locked, true)).toBe("accepted");
    expect(answerPhase(locked, false)).toBe("locked");
    expect(submitBlocker(onSlide(), open)).toMatch(/Choose/);
  });

  it("restores the accepted answer from a snapshot and keeps the newest revision", () => {
    const restored = syncAnswer(onSlide(), "q1", {
      slideId: "q1",
      selectedOptions: [2],
      revision: 2,
      locked: false,
      editable: true,
    });
    expect(restored.accepted?.revision).toBe(2);
    const older = syncAnswer(restored, "q1", {
      slideId: "q1",
      selectedOptions: [1],
      revision: 1,
      locked: false,
      editable: true,
    });
    expect(older.accepted?.selectedOptions).toEqual([2]);

    // A replayed acknowledgement for an older revision does not win either.
    const edit = submit(toggleOption(restored, 0, false), "k3");
    const replay = receiveAck(
      { ...edit.state, accepted: { ...restored.accepted!, revision: 5 } },
      edit.attempt,
      okAck("k3", { revision: 3, selectedOptions: [0], editable: true }),
    );
    expect(replay.accepted?.revision).toBe(5);
  });

  it("clears the attempt when a snapshot shows that it landed", () => {
    const first = submit(toggleOption(onSlide(), 1, false), "k1");
    const lost = receiveAck(
      first.state,
      first.attempt,
      failAck("k1", "PULSE_REALTIME_UNAVAILABLE", true),
    );
    const synced = syncAnswer(lost, "q1", {
      slideId: "q1",
      selectedOptions: [1],
      revision: 1,
      locked: true,
      editable: false,
    });
    expect(synced.attempt).toBeNull();
    expect(answerPhase(synced, true)).toBe("accepted");
  });

  it("supports multi-select toggling", () => {
    let state = onSlide();
    state = toggleOption(state, 2, true);
    state = toggleOption(state, 0, true);
    expect(shownSelection(state)).toEqual([0, 2]);
    state = toggleOption(state, 2, true);
    expect(shownSelection(state)).toEqual([0]);
  });
});
