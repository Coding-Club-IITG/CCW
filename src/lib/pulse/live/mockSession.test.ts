import { describe, expect, it } from "vitest";

import {
  buildPulseLiveFixture,
  PULSE_LIVE_SCENARIOS,
  runMockHostAction,
  submitMockAnswer,
} from "@/lib/pulse/live/fixtures";
import { hostActionStates } from "@/lib/pulse/live/hostControls";
import { readPulseLiveView } from "@/lib/pulse/live/liveView";
import {
  createPulseMockSession,
  defaultMockSessionOptions,
  type PulseMockConnection,
} from "@/lib/pulse/live/mockSession";
import { clockRemainingMs } from "@/lib/pulse/live/countdown";

/** Strings that only hosts may ever receive. */
const PRIVATE = [
  "ishaan.private@example.test",
  "meera.private@example.test",
  "SECRET-ROLL-4821",
  "SECRET-ROLL-1093",
  "asha.host@example.test",
  "registrationResponses",
  "never projected",
];

function payload(connection: PulseMockConnection) {
  return JSON.stringify(connection.store.getState());
}

function view(connection: PulseMockConnection) {
  return readPulseLiveView(connection.store.getState());
}

function expectNoPrivateFields(connection: PulseMockConnection) {
  const json = payload(connection);
  for (const secret of PRIVATE) expect(json).not.toContain(secret);
  for (const key of [
    "ownershipId",
    "connectionId",
    "activePresenterId",
    "slideOrder",
  ])
    expect(json).not.toContain(`"${key}"`);
}

function clockedSession() {
  let time = Date.parse("2026-12-30T10:00:00.000Z");
  const session = createPulseMockSession(
    defaultMockSessionOptions({ now: () => time }),
  );
  return {
    session,
    advance(ms: number) {
      time += ms;
      session.tick();
    },
    now: () => time,
  };
}

describe("Pulse mock live session", () => {
  it("runs the issue's example: a timed MCQ with pause, reconnect, close and reveal", async () => {
    const { session, advance, now } = clockedSession();
    const host = session.connect({ kind: "host", actorId: "host-asha" });
    const projector = session.connect({
      kind: "projector",
      actorId: "host-asha",
    });
    const ishaan = session.connect({
      kind: "participant",
      actorId: "p-ishaan",
    });
    const meera = session.connect({ kind: "participant", actorId: "p-meera" });
    const deckOrder = session.slides.map((slide) => slide.slideId);

    expect((await runMockHostAction(host, "claim")).ok).toBe(true);
    expect((await runMockHostAction(host, "start")).ok).toBe(true);
    expect((await runMockHostAction(host, "next", { deckOrder })).ok).toBe(
      true,
    );
    expect(view(ishaan).question?.slideId).toBe("q-cache");
    expect(clockRemainingMs(view(ishaan).timer?.question, now(), 0)).toBe(
      20_000,
    );

    // One participant submits; the other only selects (nothing is sent).
    advance(5_000);
    const ack = await submitMockAnswer(ishaan, [1]);
    expect(ack.ok).toBe(true);

    // Pause: both clocks freeze for everyone.
    expect((await runMockHostAction(host, "pause")).ok).toBe(true);
    advance(30_000);
    for (const connection of [host, projector, ishaan, meera]) {
      const timer = view(connection).timer!;
      expect(timer.paused).toBe(true);
      expect(clockRemainingMs(timer.question, now(), 0)).toBe(15_000);
    }

    // Reconnect the first participant: the accepted answer is restored.
    ishaan.drop();
    expect(view(ishaan).sync).toBe("reconnecting");
    expect(view(ishaan).connected).toBe(false);
    ishaan.restore();
    expect(view(ishaan).self?.response).toMatchObject({
      slideId: "q-cache",
      selectedOptions: [1],
    });

    // Before reveal, the projector and participants have no answer key.
    for (const connection of [projector, ishaan, meera]) {
      expect(view(connection).question?.correctOptions).toBeNull();
      expectNoPrivateFields(connection);
    }

    expect((await runMockHostAction(host, "resume")).ok).toBe(true);
    expect(clockRemainingMs(view(meera).timer?.question, now(), 0)).toBe(
      15_000,
    );
    expect((await runMockHostAction(host, "close_responses")).ok).toBe(true);
    expect(view(meera).responsesOpen).toBe(false);

    // Meera's unsent selection earns no points; Ishaan's answer scores.
    expect(session.inspect().scores).toEqual({ "p-ishaan": 100, "p-meera": 0 });

    expect((await runMockHostAction(host, "reveal_answer")).ok).toBe(true);
    expect((await runMockHostAction(host, "reveal_results")).ok).toBe(true);
    expect((await runMockHostAction(host, "reveal_ranking")).ok).toBe(true);

    // All authorized views agree.
    const shared = [host, projector, ishaan, meera].map((connection) => {
      const v = view(connection);
      return {
        version: v.version,
        status: v.status,
        slide: v.activeSlideId,
        correct: v.question?.correctOptions,
        counts: v.revealedCounts,
        rankings: v.rankings,
      };
    });
    for (const entry of shared) expect(entry).toEqual(shared[0]);
    expect(shared[0].correct).toEqual([1]);
    expect(shared[0].counts).toEqual({ "0": 0, "1": 1, "2": 0, "3": 0 });
    expect(shared[0].rankings?.[0]).toMatchObject({
      displayName: "Ishaan#4821",
      score: 100,
    });
    for (const connection of [projector, ishaan, meera])
      expectNoPrivateFields(connection);
  });

  it("locks the question when its timer runs out", async () => {
    const { session, advance } = clockedSession();
    const host = session.connect({ kind: "host", actorId: "host-asha" });
    const meera = session.connect({ kind: "participant", actorId: "p-meera" });
    await runMockHostAction(host, "claim");
    await runMockHostAction(host, "start");
    await runMockHostAction(host, "next", {
      deckOrder: session.slides.map((slide) => slide.slideId),
    });
    advance(19_999);
    expect(view(meera).responsesOpen).toBe(true);
    advance(1);
    expect(view(meera).responsesOpen).toBe(false);
    const late = await submitMockAnswer(meera, [1]);
    expect(late.ok).toBe(false);
    expect(late.ok ? null : late.error.code).toBe("PULSE_DEADLINE_EXPIRED");
  });

  it("replays a retried submission instead of counting it twice", async () => {
    const fixture = await buildPulseLiveFixture("live-question");
    fixture.participantA.loseNextReply();
    const lost = await submitMockAnswer(fixture.participantA, [1], "key-1");
    expect(lost.ok).toBe(false);
    const retry = await fixture.participantA.sendCommand(
      "participant.submit",
      { slideId: "q-cache", selectedOptions: [1], baseRevision: 0 },
      "key-1",
    );
    expect(retry).toMatchObject({ ok: true, replayed: true });
    const answers = fixture.session.inspect().answers["q-cache"];
    expect(Object.keys(answers)).toEqual(["p-ishaan"]);
    expect(answers["p-ishaan"].revision).toBe(1);
  });

  it("moves control on hand-off and refuses the former presenter", async () => {
    const fixture = await buildPulseLiveFixture("live-question");
    const before = view(fixture.host);
    const ack = await runMockHostAction(fixture.host, "handoff", {
      handoffTargetId: "host-ravi",
    });
    expect(ack.ok).toBe(true);

    // The former presenter returns as a co-host without controls.
    const former = view(fixture.host);
    expect(former.role).toBe("host");
    expect(former.presenter.ownershipId).toBeNull();
    const states = hostActionStates(former, {
      nextSlideId: "q-sched",
      activeSlideClosed: false,
      pending: null,
      handoffTargetId: null,
    });
    expect(states.pause).toEqual({
      enabled: false,
      reason: "Claim control first.",
    });
    expect(states.claim).toEqual({
      enabled: false,
      reason: "Another host is presenting.",
    });

    // Replaying an old control command with the old ownership fails.
    const stale = await fixture.host.sendCommand("quiz.pause", {
      connectionId: before.presenter.connectionId,
      ownershipId: before.presenter.ownershipId,
    });
    expect(stale.ok).toBe(false);
    expect(fixture.session.inspect().status).toBe("live");

    expect(view(fixture.cohost).role).toBe("presenter");
    expect((await runMockHostAction(fixture.cohost, "pause")).ok).toBe(true);
  });

  it("ends access at once when a participant is removed", async () => {
    const fixture = await buildPulseLiveFixture("live-question");
    fixture.session.removeParticipant("p-meera", true);
    const state = fixture.participantB.store.getState();
    expect(state.status).toBe("access_denied");
    expect(state.view).toEqual({});
    expect(view(fixture.participantA).participantCount).toBe(1);
  });

  it.each(PULSE_LIVE_SCENARIOS)(
    "keeps private fields out of projector and participant payloads (%s)",
    async (scenario) => {
      const fixture = await buildPulseLiveFixture(scenario);
      for (const connection of [
        fixture.projector,
        fixture.participantA,
        fixture.participantB,
      ])
        expectNoPrivateFields(connection);
      const revealed = scenario === "revealed" || scenario === "completed";
      for (const connection of [fixture.projector, fixture.participantB]) {
        const question = view(connection).question;
        if (question) expect(question.correctOptions !== null).toBe(revealed);
      }
      // Hosts do get the management fields.
      expect(payload(fixture.host)).toContain("ishaan.private@example.test");
    },
  );
});
