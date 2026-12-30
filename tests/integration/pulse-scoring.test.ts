import { randomUUID } from "node:crypto";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { createPulseAggregates } from "@/lib/pulse/aggregates";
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
const service = createPulseAggregates(live, () => deck.slides);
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
    expect(await change("p1", 2, [1])).toBe(false);
    expect(await change("p1", 3, [2])).toBe(false);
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
    expect(await change("p1", 1, [0], "A", "q2")).toBe(false);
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
