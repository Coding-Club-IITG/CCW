import { randomUUID } from "node:crypto";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { createPulseScoring } from "@/lib/pulse/aggregates";
import { createPulseLeaderboard } from "@/lib/pulse/leaderboard";
import {
  defaultPulseConfig,
  pulseCompleteDeckSchema,
} from "@/lib/pulse/deckSchemas";
import { createPulseLiveState } from "@/lib/pulse/realtime/liveState";
import { getRedis } from "@/lib/redis";

const prefix = "pulse:test-scoring:" + randomUUID();
const deliverEvent = vi.fn();
const requireSnapshot = vi.fn();
const live = createPulseLiveState({
  keyPrefix: prefix,
  deliverEvent,
  requireSnapshot,
});
const question = {
  text: "Choose",
  options: ["A", "B", "C", "D"],
  multipleAnswers: true,
  correctOptions: [0, 2],
};
const deck = pulseCompleteDeckSchema.parse({
  ...defaultPulseConfig(),
  slides: [
    { slideId: "q1", order: 0, type: "mcq", content: question },
    {
      slideId: "q2",
      order: 1,
      type: "mcq",
      content: { ...question, poll: true, correctOptions: [] },
    },
  ],
  settings: { scoring: { penalty: 10, partialCredit: true } },
});
const service = createPulseScoring(live, () => deck);
const leaderboard = createPulseLeaderboard(live);
const answer = (
  participantId: string,
  selectedOptions: number[],
  revision = 1,
  quizId = "A",
  slideId = "q1",
) => ({
  participantId,
  selectedOptions,
  revision,
  quizId,
  slideId,
  questionDurationMs: null,
  remainingActiveMs: null,
});
const close = (
  responses: ReturnType<typeof answer>[],
  quizId = "A",
  slideId = "q1",
  scorer = service,
) =>
  scorer.scoreFinalResponses({
    handoffId: quizId + ":" + slideId,
    quizId,
    slideId,
    responses,
  });
const change = (
  participantId: string,
  revision: number,
  selectedOptions: number[],
  quizId = "A",
  slideId = "q1",
) =>
  service.onResponseChanged({
    quizId,
    slideId,
    participantId,
    previous: null,
    next: { revision, selectedOptions },
  });

beforeEach(async () => {
  await live.initialize("A", { status: "live", activeSlideId: "q1" });
  await live.initialize("B", { status: "live", activeSlideId: "q2" });
});
afterEach(async () => {
  const redis = await getRedis();
  const keys = await redis.keys(prefix + ":*");
  if (keys.length) await redis.del(keys);
});

describe("live chart counts", () => {
  it("matches a full recount after concurrent edits, retries and stale callbacks", async () => {
    const answers = Array.from({ length: 30 }, (_, i) => [i % 4, (i + 2) % 4]);
    await Promise.all(
      answers.flatMap((options, i) => [
        change("p" + i, 1, [3]),
        change("p" + i, 2, options),
        change("p" + i, 2, options),
        change("p" + i, 1, [3]),
      ]),
    );
    const counts = [0, 1, 2, 3].map(
      (i) => answers.filter((a) => a.includes(i)).length,
    );
    const correctCount = answers.filter(
      (a) => a.includes(0) && a.includes(2),
    ).length;
    expect(await service.readChart("A", "q1")).toEqual({
      slideId: "q1",
      participantCount: answers.length,
      optionCounts: { ...counts },
      correctCount,
      incorrectCount: answers.length - correctCount,
    });
  });
  it("replaces the stored contribution once even if the caller missed an edit", async () => {
    await change("p1", 1, [0, 1]);
    await change("p2", 1, [0, 2]);
    await change("p1", 3, [2]);
    await change("p1", 2, [1]);
    await change("p1", 3, [2]);
    const chart = {
      slideId: "q1",
      participantCount: 2,
      optionCounts: { 0: 1, 1: 0, 2: 2, 3: 0 },
      correctCount: 1,
      incorrectCount: 1,
    };
    expect(await service.readChart("A", "q1")).toEqual(chart);
    expect(await live.loadQuizState("A")).toMatchObject({
      version: 3,
      aggregates: chart,
    });
    expect(deliverEvent).toHaveBeenCalledTimes(3);
    expect(deliverEvent).toHaveBeenLastCalledWith(
      expect.objectContaining({ audience: "hosts", payload: chart }),
    );
  });
  it("isolates quizzes and slides and counts a multi-select poll once", async () => {
    await Promise.all([
      change("p1", 1, [0, 2]),
      change("p1", 1, [0, 1], "B", "q2"),
    ]);
    expect(await service.readChart("B", "q2")).toEqual({
      slideId: "q2",
      participantCount: 1,
      optionCounts: { 0: 1, 1: 1, 2: 0, 3: 0 },
    });
    expect(await service.readChart("A", "q1")).toMatchObject({
      participantCount: 1,
      correctCount: 1,
    });
    await change("p1", 1, [0], "A", "q2");
    expect(await service.readChart("A", "q2")).toMatchObject({
      participantCount: 0,
    });
  });
  it("rejects invalid selections, invalid revisions and missing live state before publishing", async () => {
    await expect(change("p1", 1, [0, 0])).rejects.toThrow();
    await expect(change("p1", 0, [1])).rejects.toThrow();
    await expect(change("p1", 1, [1], "missing")).rejects.toThrow();
    expect(deliverEvent).not.toHaveBeenCalled();
    expect(await live.loadQuizState("A")).toMatchObject({ version: 0 });
  });
});

describe("locked scores and rankings", () => {
  it("matches a full recalculation for 500 participants after a concurrent burst and corrections", async () => {
    const choices = [[0, 2], [0], [0, 1], [1, 3], [0, 1, 2, 3]];
    const responses = Array.from({ length: 500 }, (_, i) =>
      answer("p" + i, choices[i % choices.length], 2),
    );
    await Promise.all(
      responses.flatMap(({ participantId, selectedOptions }) => [
        change(participantId, 1, [1]),
        change(participantId, 2, selectedOptions),
        change(participantId, 2, selectedOptions),
        change(participantId, 1, [1]),
      ]),
    );
    await Promise.all([close(responses), close(responses)]);
    const corrected = responses.map((r, i) =>
      i % 7 === 0 ? answer(r.participantId, [0, 2], 3) : r,
    );
    await Promise.all([close(corrected), close(responses), close(corrected)]);
    const expected = corrected.map(({ selectedOptions }) =>
      selectedOptions.reduce(
        (total, index) => total + (index % 2 === 0 ? 50 : -10),
        0,
      ),
    );
    const rows = await leaderboard.top("A");
    expect(rows).toHaveLength(500);
    for (const { participantId, rank, score } of rows) {
      const total = expected[Number(participantId.slice(1))];
      expect(score).toBe(total);
      expect(rank).toBe(1 + expected.filter((value) => value > total).length);
    }
    const count = (i: number) =>
      corrected.filter((r) => r.selectedOptions.includes(i)).length;
    const correctCount = expected.filter((score) => score === 100).length;
    expect(await service.readChart("A", "q1")).toEqual({
      slideId: "q1",
      participantCount: 500,
      optionCounts: { 0: count(0), 1: count(1), 2: count(2), 3: count(3) },
      correctCount,
      incorrectCount: 500 - correctCount,
    });
    expect(deliverEvent).toHaveBeenCalledTimes(1002);
  }, 15000);

  it("keeps all keys unchanged and emits nothing on a Redis write failure", async () => {
    const redis = await getRedis();
    const key = live.leaderboardKey("A");
    await redis.set(key, "wrong-type");
    await expect(close([answer("p1", [0, 2])])).rejects.toThrow(/WRONGTYPE/);
    expect(await live.loadQuizState("A")).toMatchObject({ version: 0 });
    expect(await live.readScore("A", "q1", "p1")).toBeNull();
    expect(await live.readChart("A", "q1")).toBeNull();
    expect(deliverEvent).not.toHaveBeenCalled();
    await redis.del(key);
    await close([answer("p1", [0, 2])]);
    expect(await leaderboard.standing("A", "p1")).toEqual({
      rank: 1,
      score: 100,
    });
  });
  it("recovers a lost Redis reply without a second score or success event", async () => {
    const redis = await getRedis();
    const scoped = redis.withAbortSignal(AbortSignal.timeout(2000));
    const run = scoped.eval.bind(scoped);
    const wrap = vi.spyOn(redis, "withAbortSignal").mockReturnValue(scoped);
    const fail = vi
      .spyOn(scoped, "eval")
      .mockImplementationOnce(async (...args) => {
        await run(...args);
        throw new Error("Lost reply");
      });
    const responses = [answer("p1", [0, 1])];
    try {
      await expect(close(responses)).rejects.toThrow(/Lost reply/);
    } finally {
      fail.mockRestore();
      wrap.mockRestore();
    }
    expect(requireSnapshot).toHaveBeenCalledWith("A");
    await close(responses);
    expect(await leaderboard.standing("A", "p1")).toEqual({
      rank: 1,
      score: 40,
    });
    expect(await live.loadQuizState("A")).toMatchObject({
      version: 1,
      aggregates: { participantCount: 1 },
    });
    expect(deliverEvent).not.toHaveBeenCalled();
  });
  it("rejects an invalid timed answer before committing a batch", async () => {
    const timed = createPulseScoring(live, () => ({
      ...deck,
      settings: {
        ...deck.settings,
        scoring: { ...deck.settings.scoring, mode: "time_based" },
      },
    }));
    await expect(
      timed.scoreFinalResponses({
        quizId: "A",
        slideId: "q1",
        handoffId: "close",
        responses: [
          {
            ...answer("p1", [0, 1]),
            remainingActiveMs: 10_000,
            questionDurationMs: 20_000,
          },
          answer("p2", [0]),
        ],
      }),
    ).rejects.toThrow(/timing/);
    expect(await leaderboard.top("A")).toEqual([]);
    expect(deliverEvent).not.toHaveBeenCalled();
  });
  it("finalizes empty slides once and returns zero counts", async () => {
    await close([]);
    await close([]);
    expect(await live.finalized("A", "q1")).toBe(true);
    expect(await service.readChart("A", "q1")).toMatchObject({
      participantCount: 0,
      optionCounts: { 0: 0, 1: 0, 2: 0, 3: 0 },
    });
    expect(await leaderboard.top("A")).toEqual([]);
    expect(deliverEvent).toHaveBeenCalledTimes(1);
  });
  it("accepts a reordered exact match for the same revision and rejects a conflicting final selection", async () => {
    await change("p1", 1, [2, 0]);
    await expect(close([answer("p1", [1])])).rejects.toThrow(/Conflicting/);
    expect(await leaderboard.top("A")).toEqual([]);
    await close([answer("p1", [0, 2])]);
    expect(await leaderboard.standing("A", "p1")).toEqual({
      rank: 1,
      score: 100,
    });
  });
  it("keeps the leaderboard across slide changes while isolating charts", async () => {
    await close([answer("p1", [0, 2])]);
    const second = {
      ...deck,
      slides: deck.slides.map((s) =>
        s.slideId === "q2" ? { ...deck.slides[0], slideId: "q2" } : s,
      ),
    };
    const scorer = createPulseScoring(live, () => second);
    await live.commit(
      {
        quizId: "A",
        actor: { kind: "host", id: "H", role: "owner" },
        command: "presenter.navigate",
        requestId: "r",
        idempotencyKey: "nav",
        payload: {},
      },
      () => ({
        patch: { activeSlideId: "q2" },
        event: {
          type: "quiz.state.changed",
          audience: "base",
          payload: { status: "live" },
        },
      }),
    );
    expect((await live.loadQuizState("A"))?.aggregates).toBeUndefined();
    await close([answer("p1", [0, 2])]);
    await expect(close([answer("p1", [1], 2)])).rejects.toThrow(/Inactive/);
    expect(await leaderboard.standing("A", "p1")).toEqual({
      rank: 1,
      score: 100,
    });
    await close([answer("p1", [1, 3], 1, "A", "q2")], "A", "q2", scorer);
    expect(await leaderboard.standing("A", "p1")).toEqual({
      rank: 1,
      score: 80,
    });
    expect(await scorer.readChart("A", "q1")).toMatchObject({
      correctCount: 1,
    });
    expect(await scorer.readChart("A", "q2")).toMatchObject({
      correctCount: 0,
    });
  });
  it("scores the live revision once, repairs a missed chart change and preserves the breakdown", async () => {
    await change("p1", 1, [0, 1]);
    const responses = [answer("p1", [0, 1]), answer("p2", [0, 2])];
    expect(await leaderboard.top("A")).toEqual([]);
    await Promise.all([close(responses), close(responses)]);
    expect(await live.readScore("A", "q1", "p1")).toEqual({
      revision: 1,
      scoringVersion: "v1",
      correct: false,
      earnedCreditCents: 5000,
      penaltyCents: 1000,
      scoreCents: 4000,
    });
    expect(await leaderboard.standing("A", "p1")).toEqual({
      rank: 2,
      score: 40,
    });
    expect(await service.readChart("A", "q1")).toMatchObject({
      participantCount: 2,
      correctCount: 1,
    });
    await change("p1", 2, [0, 2]);
    expect(deliverEvent).toHaveBeenCalledTimes(2);
  });
  it("applies the 30 to 80 correction once and ignores a late lower revision", async () => {
    const previous = answer("p1", [0, 1, 3]);
    const edited = answer("p1", [0, 1, 2, 3], 2);
    await close([previous]);
    expect(await leaderboard.standing("A", "p1")).toEqual({
      rank: 1,
      score: 30,
    });
    await Promise.all([close([edited]), close([edited]), close([previous])]);
    expect(await leaderboard.standing("A", "p1")).toEqual({
      rank: 1,
      score: 80,
    });
    expect(await service.readChart("A", "q1")).toMatchObject({
      participantCount: 1,
      optionCounts: { 0: 1, 1: 1, 2: 1, 3: 1 },
    });
    expect(deliverEvent).toHaveBeenCalledTimes(2);
  });
  it("ranks ties by strictly greater scores, preserves negatives, and isolates quizzes", async () => {
    await close([
      answer("p1", [0, 2]),
      answer("p2", [0]),
      answer("p3", [2]),
      answer("p4", [1, 3]),
    ]);
    expect((await leaderboard.top("A")).map((r) => r.rank)).toEqual([
      1, 2, 2, 4,
    ]);
    expect(await leaderboard.standing("A", "p4")).toEqual({
      score: -20,
      rank: 4,
    });
    expect(await leaderboard.standing("A", "p2")).toEqual({
      score: 50,
      rank: 2,
    });
    expect(await leaderboard.top("A", 2)).toHaveLength(2);
    expect(await leaderboard.standing("B", "p1")).toBeNull();
    await close([answer("p1", [0], 1, "B", "q2")], "B", "q2");
    expect(await leaderboard.top("B")).toEqual([]);
  });
  it("applies a cumulative floor without losing the underlying negative contribution", async () => {
    const scorer = createPulseScoring(live, () => ({
      ...deck,
      settings: {
        ...deck.settings,
        scoring: { ...deck.settings.scoring, scoreFloor: 0 },
      },
    }));
    await close([answer("p1", [1, 3])], "A", "q1", scorer);
    expect(await leaderboard.standing("A", "p1")).toEqual({
      score: 0,
      rank: 1,
    });
    await close([answer("p1", [0], 2)], "A", "q1", scorer);
    expect(await leaderboard.standing("A", "p1")).toEqual({
      score: 50,
      rank: 1,
    });
  });
  it("rejects invalid batches before writing any score", async () => {
    await expect(
      close([answer("p1", [0]), answer("p2", [1], 1, "B")]),
    ).rejects.toThrow();
    await expect(
      close([answer("p1", [0]), answer("p1", [1])]),
    ).rejects.toThrow();
    expect(await leaderboard.top("A")).toEqual([]);
    expect(deliverEvent).not.toHaveBeenCalled();
  });
});
