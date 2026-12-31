import { randomUUID } from "node:crypto";
import mongoose from "mongoose";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { createPulseScoring } from "@/lib/pulse/aggregates";
import {
  defaultPulseConfig,
  pulseCompleteDeckSchema,
} from "@/lib/pulse/deckSchemas";
import { createPulseResults } from "@/lib/pulse/results";
import { createPulseLiveState } from "@/lib/pulse/realtime/liveState";
import {
  projectEvent,
  projectSnapshot,
  type PulseSourceEvent,
} from "@/lib/pulse/realtime/projector";
import { getRedis } from "@/lib/redis";
import PulseParticipant from "@/models/PulseParticipant";
import { startTestMongo, stopTestMongo } from "../utils/mongodb";

const prefix = "pulse:test-results:" + randomUUID();
const deliverEvent = vi.fn<(event: PulseSourceEvent) => void>();
const live = createPulseLiveState({
  keyPrefix: prefix,
  deliverEvent,
  requireSnapshot: vi.fn(),
});
const deck = pulseCompleteDeckSchema.parse({
  ...defaultPulseConfig(),
  slides: [
    {
      type: "mcq",
      slideId: "q1",
      order: 0,
      content: { text: "Question", options: ["A", "B"], correctOptions: [1] },
    },
  ],
  settings: {
    scoring: { penalty: 10 },
    reveal: { showParticipantScore: true },
  },
});
const participants = ["P1", "P2", "P3"].map((actorId, i) => ({
  actorId,
  participantId: "record-" + i,
  visibleName: "Player#000" + i,
  blocked: i === 2,
  removed: false,
  email: "secret@iitg.ac.in",
  registrationResponses: { secret: "private" },
  displayName: "Player",
}));
const host = {
  quizId: "A",
  actor: { kind: "host", id: "H", role: "owner" },
  isPresenter: true,
} as const;
const viewer = {
  quizId: "A",
  actor: { kind: "participant", id: "P1", role: "participant" },
  isPresenter: false,
} as const;
const screen = { ...host, isPresenterView: true };
const request = {
  quizId: "A",
  slideId: "q1",
  version: 1,
  kind: "results",
} as const;
const results = createPulseResults(
  live,
  () => deck,
  async () => participants,
);
const scorer = createPulseScoring(live, () => deck);
beforeEach(async () => {
  await live.initialize("A", {
    status: "live",
    activeSlideId: "q1",
    participants,
  });
});
afterEach(async () => {
  const redis = await getRedis();
  const keys = await redis.keys(prefix + ":*");
  if (keys.length) await redis.del(keys);
});

async function finalize() {
  await scorer.scoreFinalResponses({
    handoffId: "A:q1:1",
    quizId: "A",
    slideId: "q1",
    responses: participants.map(({ participantId }, i) => ({
      quizId: "A",
      slideId: "q1",
      participantId,
      revision: 1,
      selectedOptions: [i === 0 ? 1 : 0],
      questionDurationMs: null,
      remainingActiveMs: null,
    })),
  });
}
describe("authorized Pulse results", () => {
  it("looks up the public label and personal score using the quiz-scoped MongoDB identity", async () => {
    await startTestMongo();
    try {
      const quizId = new mongoose.Types.ObjectId().toString();
      const identity = {
        iitgUserId: "P1",
        email: "person@iitg.ac.in",
        displayName: "Player",
        visibleSuffix: "#4567",
        visibleName: "Player#4567",
      };
      const participant = await PulseParticipant.create({ quizId, identity });
      await PulseParticipant.create({
        quizId: new mongoose.Types.ObjectId(),
        identity,
      });
      await live.initialize(quizId, { status: "live", activeSlideId: "q1" });
      await scorer.scoreFinalResponses({
        quizId,
        slideId: "q1",
        handoffId: "close",
        responses: [
          {
            quizId,
            slideId: "q1",
            participantId: String(participant._id),
            revision: 1,
            selectedOptions: [1],
            questionDurationMs: null,
            remainingActiveMs: null,
          },
        ],
      });
      const provider = createPulseResults(live, () => deck);
      expect(
        await provider.read({ ...request, quizId, kind: "ranking" }),
      ).toEqual({
        rankings: [{ rank: 1, displayName: "Player#4567", score: 100 }],
      });
      expect(await provider.personalScore({ ...viewer, quizId })).toEqual({
        score: 100,
      });
    } finally {
      await stopTestMongo();
    }
  });
  it("keeps the chart private until a versioned reveal and restores it on reconnect", async () => {
    await expect(results.read({ ...request, version: 0 })).rejects.toThrow(
      /finalized/,
    );
    await finalize();
    const state = (await live.loadQuizState("A"))!;
    const own = (await live.loadQuizState("A", viewer.actor.id))!;
    expect(projectSnapshot(viewer, own).state?.self).toMatchObject({
      score: 100,
    });
    expect(own.participants?.[1].score).toBeUndefined();
    expect(
      projectSnapshot(
        { ...viewer, actor: { ...viewer.actor, id: "P2" } },
        (await live.loadQuizState("A", "P2"))!,
      ).state?.self,
    ).toMatchObject({ score: -10 });
    expect(
      projectSnapshot(
        { ...viewer, actor: { ...viewer.actor, id: "P3" } },
        state,
      ).state?.self,
    ).toBeUndefined();
    expect(projectSnapshot(host, state).state?.aggregates).toMatchObject({
      participantCount: 3,
      correctCount: 1,
    });
    expect(projectEvent(viewer, deliverEvent.mock.calls[0][0])).toMatchObject({
      type: "participant.scored",
      payload: { score: 100 },
    });
    expect(projectEvent(screen, deliverEvent.mock.calls[0][0])).toBeNull();
    for (const user of [viewer, screen]) {
      expect(projectSnapshot(user, state).state).not.toHaveProperty("results");
    }
    const reveal = await results.prepareReveal(request);
    const op = {
      quizId: "A",
      actor: host.actor,
      requestId: "reveal",
      command: "quiz.reveal",
      idempotencyKey: "reveal",
      payload: { kind: "results" },
      expectedVersion: 1,
    };
    await live.commit(op, () => reveal);
    const expected = { optionCounts: { 0: 2, 1: 1 } };
    for (const user of [host, viewer, screen]) {
      expect(
        projectEvent(user, deliverEvent.mock.calls[1][0])?.payload,
      ).toEqual({ slideId: "q1", results: expected });
      expect(
        projectSnapshot(user, (await live.loadQuizState("A"))!).state?.results,
      ).toEqual(expected);
    }
    await expect(results.read(request)).rejects.toThrow(/Stale/);
    await scorer.scoreFinalResponses({
      quizId: "A",
      slideId: "q1",
      handoffId: "correction",
      responses: [
        {
          quizId: "A",
          slideId: "q1",
          participantId: "record-0",
          revision: 2,
          selectedOptions: [0],
          questionDurationMs: null,
          remainingActiveMs: null,
        },
      ],
    });
    const correction = deliverEvent.mock.calls[2][0];
    expect(projectEvent(viewer, correction)?.payload).toEqual({
      score: -10,
      results: null,
    });
    expect(projectEvent(screen, correction)?.payload).toEqual({
      slideId: "q1",
      results: null,
    });
    expect(projectEvent(host, correction)?.payload).toMatchObject({
      results: null,
      optionCounts: { 0: 3, 1: 0 },
    });
    expect(
      projectSnapshot(viewer, (await live.loadQuizState("A", viewer.actor.id))!)
        .state,
    ).not.toHaveProperty("results");
    const updated = await results.prepareReveal({ ...request, version: 3 });
    await live.commit(
      { ...op, expectedVersion: 3, idempotencyKey: "updated" },
      () => updated,
    );
    expect((await live.loadQuizState("A"))?.presenterResults).toEqual({
      optionCounts: { 0: 3, 1: 0 },
    });
    expect(
      await live.commit(
        { ...op, expectedVersion: undefined, idempotencyKey: "late" },
        () => reveal,
      ),
    ).toMatchObject({ ok: false });
  });
  it("exposes only public names and scores, with independent ranking and chart settings", async () => {
    await finalize();
    const ranking = { ...request, kind: "ranking" } as const;
    expect(
      projectSnapshot(viewer, (await live.loadQuizState("A"))!).state,
    ).not.toHaveProperty("results");
    const reveal = await results.prepareReveal(ranking);
    expect(
      projectEvent(viewer, {
        ...deliverEvent.mock.calls[0][0],
        ...reveal!.event,
      })?.payload,
    ).toEqual({
      slideId: "q1",
      results: {
        rankings: [
          { rank: 1, displayName: "Player#0000", score: 100 },
          { rank: 2, displayName: "Player#0001", score: -10 },
        ],
      },
    });
    expect(await results.read(ranking)).toEqual({
      rankings: [
        { rank: 1, displayName: "Player#0000", score: 100 },
        { rank: 2, displayName: "Player#0001", score: -10 },
      ],
    });
    const disabled = createPulseResults(
      live,
      () => ({
        ...deck,
        settings: {
          ...deck.settings,
          leaderboard: { ...deck.settings.leaderboard, enabled: false },
        },
      }),
      async () => participants,
    );
    expect(await disabled.prepareReveal(ranking)).toBeNull();
    expect(await disabled.read(request)).toEqual({
      optionCounts: { 0: 2, 1: 1 },
    });
    expect(await results.read({ ...request, kind: "answer" })).toEqual({});
  });
  it("resolves personal scores using verified identities and prevents blocked and cross-quiz access", async () => {
    await finalize();
    expect(await results.personalScore(viewer)).toEqual({ score: 100 });
    expect(
      await results.personalScore({
        ...viewer,
        actor: { ...viewer.actor, id: "P2" },
      }),
    ).toEqual({ score: -10 });
    expect(
      await results.personalScore({
        ...viewer,
        actor: { ...viewer.actor, id: "P3" },
      }),
    ).toBeNull();
    expect(
      await results.personalScore({
        ...viewer,
        actor: { ...viewer.actor, id: "record-0" },
      }),
    ).toBeNull();
    expect(await results.personalScore({ ...viewer, quizId: "B" })).toBeNull();
    expect(await results.personalScore(screen)).toBeNull();
    const hidden = createPulseResults(
      live,
      () => ({
        ...deck,
        settings: {
          ...deck.settings,
          reveal: { ...deck.settings.reveal, showParticipantScore: false },
        },
      }),
      async () => participants,
    );
    expect(await hidden.personalScore(viewer)).toBeNull();
  });
});
