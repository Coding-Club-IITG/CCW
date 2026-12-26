import { randomUUID } from "node:crypto";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { io } from "socket.io-client";
import { afterEach, describe, expect, it } from "vitest";

import { pulseLiveStateKey } from "@/lib/pulse/realtime/liveState";
import type { PulseAck } from "@/lib/pulse/realtime/protocol";
import { attachPulseSocketServer } from "@/lib/pulse/realtime/socketServer";
import {
  createPulseAnswerService,
  type PulseFinalResponseScorer,
  type PulseResponseChange,
} from "@/lib/pulse/responses/answerService";
import {
  evaluateAnswerWindow,
  type PulseAnswerWindow,
} from "@/lib/pulse/responses/answerWindow";
import type {
  PulseFinalResponse,
  PulseResponseRepository,
} from "@/lib/pulse/responses/responseRepository";
import {
  createPulseResponseStore,
  type PulseResponseStore,
} from "@/lib/pulse/responses/responseStore";
import { getRedis } from "@/lib/redis";

const prefix = "pulse:test-answers:" + randomUUID();
const START = 1_800_000_000_000;
let clock = START;
const now = () => clock;

afterEach(async () => {
  clock = START;
  const redis = await getRedis();
  const keys = await redis.keys(prefix + ":*");
  if (keys.length) await redis.del(keys);
});

function window(extra: Partial<PulseAnswerWindow> = {}): PulseAnswerWindow {
  return {
    slideId: "q1",
    generation: 1,
    responsesOpen: true,
    paused: false,
    questionDeadlineAt: START + 20_000,
    overallDeadlineAt: START + 60_000,
    questionDurationMs: 20_000,
    allowAnswerEditing: false,
    optionCount: 4,
    multipleAnswers: false,
    ...extra,
  };
}

async function setState(
  quizId: string,
  state: {
    status?: string;
    activeSlideId?: string | null;
    answerWindow?: PulseAnswerWindow | null;
  } = {},
  keyPrefix = prefix,
) {
  const redis = await getRedis();
  await redis.hSet(pulseLiveStateKey(quizId, keyPrefix), {
    version: "1",
    source: JSON.stringify({
      status: "live",
      activeSlideId: "q1",
      answerWindow: window(),
      ...state,
    }),
  });
}

const participant = (id: string) => ({
  actor: { kind: "participant", id, role: "participant" } as const,
});

function command(
  quizId: string,
  requestId: string,
  idempotencyKey: string,
  payload: Record<string, unknown>,
) {
  return {
    type: "pulse.command",
    quizId,
    requestId,
    idempotencyKey,
    command: "participant.submit",
    payload,
  };
}

const answer = (
  selectedOptions: number[],
  baseRevision = 0,
  slideId = "q1",
) => ({
  slideId,
  selectedOptions,
  baseRevision,
});

/** Fake MongoDB repository: keeps the latest saved final answers, can fail on demand. */
function memoryRepository() {
  const saved = new Map<string, PulseFinalResponse>();
  let failures = 0;
  const repository: PulseResponseRepository = {
    async saveFinalResponses(responses) {
      if (failures > 0) {
        failures -= 1;
        throw new Error("MongoDB unavailable");
      }
      for (const response of responses)
        saved.set(
          `${response.quizId}:${response.slideId}:${response.participantId}`,
          response,
        );
    },
  };
  return { repository, saved, failNext: (count = 1) => (failures = count) };
}

/** Recording scorer (5.4 stand-in): records each successful hand-off. */
function recordingScorer() {
  const calls: Parameters<
    PulseFinalResponseScorer["scoreFinalResponses"]
  >[0][] = [];
  let failures = 0;
  const scorer: PulseFinalResponseScorer = {
    async scoreFinalResponses(input) {
      if (failures > 0) {
        failures -= 1;
        throw new Error("Scoring unavailable");
      }
      calls.push(input);
    },
  };
  return { scorer, calls, failNext: (count = 1) => (failures = count) };
}

function setup(
  extra: Partial<Parameters<typeof createPulseAnswerService>[0]> = {},
) {
  const blocked = new Set<string>();
  const changes: PulseResponseChange[] = [];
  const repo = memoryRepository();
  const scoring = recordingScorer();
  const service = createPulseAnswerService({
    keyPrefix: prefix,
    idempotencyKeyPrefix: prefix + ":cmd",
    participantResolver: async ({ actor }) =>
      blocked.has(actor.id) ? null : { participantId: "part-" + actor.id },
    repository: repo.repository,
    scorer: scoring.scorer,
    onResponseChanged: (change) => {
      changes.push(change);
    },
    rateLimit: { limit: 1_000, windowMs: 10_000 },
    now,
    ...extra,
  });
  const store = createPulseResponseStore({ keyPrefix: prefix });
  return { service, store, blocked, changes, repo, scoring };
}

describe("Pulse 5.3 answer submission", () => {
  it("replays a lost acknowledgement, keeps the latest edit and scores it once", async () => {
    const quizId = randomUUID();
    const { service, store, scoring, changes } = setup();
    await setState(quizId, {
      answerWindow: window({ allowAnswerEditing: true }),
    });
    const p1 = participant("P1");

    // A is accepted, but the participant never sees the reply.
    clock = START + 2_000;
    const first = await service.handleSubmit(
      command(quizId, "r1", "k1", answer([0])),
      p1,
    );
    expect(first).toMatchObject({
      ok: true,
      replayed: false,
      result: { status: "accepted", revision: 1, selectedOptions: [0] },
    });

    // The retry keeps the key and returns the same accepted revision.
    clock = START + 3_000;
    const retry = await service.handleSubmit(
      command(quizId, "r2", "k1", answer([0])),
      p1,
    );
    expect(retry).toMatchObject({
      ok: true,
      requestId: "r2",
      replayed: true,
      result: { revision: 1, selectedOptions: [0] },
    });

    // A deliberate change to B uses a new key and the accepted revision as its base.
    clock = START + 4_000;
    const edit = await service.handleSubmit(
      command(quizId, "r3", "k2", answer([1], 1)),
      p1,
    );
    expect(edit).toMatchObject({
      ok: true,
      replayed: false,
      result: { revision: 2, selectedOptions: [1], editable: true },
    });

    // A delayed retry of A only replays A's old outcome; it cannot replace B.
    const late = await service.handleSubmit(
      command(quizId, "r4", "k1", answer([0])),
      p1,
    );
    expect(late).toMatchObject({
      ok: true,
      replayed: true,
      result: { revision: 1 },
    });
    expect(await store.readEntry(quizId, "q1", "part-P1")).toMatchObject({
      selectedOptions: [1],
      revision: 2,
      receivedAt: START + 4_000,
      firstReceivedAt: START + 2_000,
      remainingActiveMs: 16_000,
    });
    expect(changes.map((c) => c.next.revision)).toEqual([1, 2]);
    expect(changes[1].previous).toEqual({ selectedOptions: [0], revision: 1 });

    // P2 only picked an option locally and never sent it.
    // The presenter closes responses while the expiry callback also fires.
    const results = await Promise.all([
      service.closeResponses({
        quizId,
        slideId: "q1",
        generation: 1,
        reason: "presenter",
      }),
      service.closeResponses({
        quizId,
        slideId: "q1",
        generation: 1,
        reason: "timer_expired",
      }),
    ]);
    expect(results.every((result) => result.ok)).toBe(true);
    const again = await service.closeResponses({
      quizId,
      slideId: "q1",
      generation: 1,
      reason: "timer_expired",
    });
    expect(again).toMatchObject({
      ok: true,
      status: "finalized",
      alreadyClosed: true,
      reason: "presenter",
      respondents: 1,
    });

    expect(scoring.calls).toHaveLength(1);
    expect(scoring.calls[0].handoffId).toBe(`${quizId}:q1:1`);
    expect(scoring.calls[0].responses).toEqual([
      expect.objectContaining({
        participantId: "part-P1",
        selectedOptions: [1],
        revision: 2,
        elapsedActiveMs: 4_000,
      }),
    ]);
  });

  it("rejects spoofed, blocked, malformed, wrong-slide, paused and late attempts without changing state", async () => {
    const quizId = randomUUID();
    const { service, store, blocked } = setup();
    await setState(quizId);
    const send = (id: string, key: string, payload: Record<string, unknown>) =>
      service.handleSubmit(
        command(quizId, "req-" + key, key, payload),
        participant(id),
      );
    const code = (ack: PulseAck) => (ack.ok ? "OK" : ack.error.code);

    expect(
      code(
        await send("P1", "spoof", { ...answer([1]), participantId: "part-P9" }),
      ),
    ).toBe("PULSE_INVALID_MESSAGE");
    const host = await service.handleSubmit(
      command(quizId, "h", "h", answer([1])),
      {
        actor: { kind: "host", id: "H", role: "owner" },
      },
    );
    expect(code(host)).toBe("PULSE_NOT_AUTHORIZED");
    const guest = await service.handleSubmit(
      command(quizId, "g", "g", answer([1])),
      {
        actor: { kind: "guest", id: "G", role: "guest" },
      },
    );
    expect(code(guest)).toBe("PULSE_NOT_AUTHORIZED");
    blocked.add("P9");
    expect(code(await send("P9", "blocked", answer([1])))).toBe(
      "PULSE_NOT_AUTHORIZED",
    );
    expect(code(await send("P1", "repeat", { ...answer([1, 1]) }))).toBe(
      "PULSE_INVALID_MESSAGE",
    );
    expect(code(await send("P1", "two", answer([0, 1])))).toBe(
      "PULSE_INVALID_MESSAGE",
    );
    expect(code(await send("P1", "range", answer([4])))).toBe(
      "PULSE_INVALID_MESSAGE",
    );
    expect(code(await send("P1", "wrong-slide", answer([1], 0, "q2")))).toBe(
      "PULSE_SLIDE_CHANGED",
    );
    await setState(quizId, {
      status: "lobby_open",
      activeSlideId: null,
      answerWindow: null,
    });
    expect(code(await send("P1", "lobby", answer([1])))).toBe(
      "PULSE_DEADLINE_EXPIRED",
    );
    await setState(quizId, { activeSlideId: "info-1", answerWindow: null });
    expect(code(await send("P1", "info", answer([1], 0, "info-1")))).toBe(
      "PULSE_INVALID_MESSAGE",
    );
    expect(await store.readAll(quizId, "q1")).toEqual([]);

    // Paused: retryable, and the same key succeeds after the resume.
    await setState(quizId, { answerWindow: window({ paused: true }) });
    const paused = await send("P1", "pause-key", answer([2]));
    expect(paused).toMatchObject({
      ok: false,
      error: { code: "PULSE_QUIZ_PAUSED", retryable: true },
    });
    expect(await store.readAll(quizId, "q1")).toEqual([]);
    await setState(quizId);
    expect(await send("P1", "pause-key", answer([2]))).toMatchObject({
      ok: true,
      result: { revision: 1, locked: true },
    });

    // Late: after the deadline, and after closure.
    clock = START + 20_000;
    expect(code(await send("P2", "late", answer([1])))).toBe(
      "PULSE_DEADLINE_EXPIRED",
    );
    clock = START + 5_000;
    await service.closeResponses({
      quizId,
      slideId: "q1",
      generation: 1,
      reason: "presenter",
    });
    await setState(quizId, {
      answerWindow: window({ allowAnswerEditing: true }),
    });
    expect(code(await send("P1", "late-edit", answer([3], 1)))).toBe(
      "PULSE_DEADLINE_EXPIRED",
    );
    expect(await store.readAll(quizId, "q1")).toEqual([
      expect.objectContaining({
        participantId: "part-P1",
        selectedOptions: [2],
        revision: 1,
      }),
    ]);
  });

  it("uses the same deadline rule as the timer at the boundary", async () => {
    const quizId = randomUUID();
    const { service } = setup();
    await setState(quizId);
    const deadline = START + 20_000;
    for (const [offset, id] of [
      [-1, "before"],
      [0, "at"],
      [1, "after"],
    ] as const) {
      const receivedAt = deadline + offset;
      const ack = await service.handleSubmit(
        command(quizId, id, id, answer([1])),
        participant(id),
        { receivedAt },
      );
      const rule = evaluateAnswerWindow({
        status: "live",
        activeSlideId: "q1",
        window: window(),
        slideId: "q1",
        receivedAt,
      });
      expect(ack.ok).toBe(rule === "open");
      expect(ack.ok).toBe(offset < 0);
    }
  });

  it("enforces both edit policies, concurrent retries and stale revisions", async () => {
    const quizId = randomUUID();
    const { service, store } = setup();
    const send = (
      id: string,
      request: string,
      key: string,
      payload: Record<string, unknown>,
    ) =>
      service.handleSubmit(
        command(quizId, request, key, payload),
        participant(id),
      );

    // Editing disabled: the first accepted answer is locked.
    await setState(quizId);
    expect(await send("P1", "a", "k1", answer([1]))).toMatchObject({
      ok: true,
      result: { locked: true, editable: false },
    });
    expect(await send("P1", "b", "k2", answer([2], 1))).toMatchObject({
      ok: false,
      error: { code: "PULSE_ALREADY_SUBMITTED" },
    });

    // Editing enabled.
    await setState(quizId, {
      answerWindow: window({ allowAnswerEditing: true }),
    });
    // Five simultaneous attempts of one action store one revision.
    const retries = await Promise.all(
      Array.from({ length: 5 }, (_, i) =>
        send("P2", "r" + i, "same", answer([3])),
      ),
    );
    expect(retries.filter((ack) => ack.ok)).not.toHaveLength(0);
    for (const ack of retries.filter((ack) => ack.ok))
      expect(ack).toMatchObject({
        result: { revision: 1, selectedOptions: [3] },
      });
    expect(await store.readEntry(quizId, "q1", "part-P2")).toMatchObject({
      revision: 1,
    });

    // Two different first answers racing: only one wins, the other is stale.
    const race = await Promise.all([
      send("P3", "x", "kx", answer([0])),
      send("P3", "y", "ky", answer([1])),
    ]);
    expect(race.filter((ack) => ack.ok)).toHaveLength(1);
    expect(race.find((ack) => !ack.ok)).toMatchObject({
      error: { code: "PULSE_VERSION_CONFLICT", retryable: false },
    });

    // An edit based on an old revision cannot overwrite a newer one.
    expect(await send("P2", "e1", "e1", answer([0], 1))).toMatchObject({
      ok: true,
      result: { revision: 2 },
    });
    expect(await send("P2", "e2", "e2", answer([1], 1))).toMatchObject({
      ok: false,
      error: { code: "PULSE_VERSION_CONFLICT" },
    });
    expect(await store.readEntry(quizId, "q1", "part-P2")).toMatchObject({
      selectedOptions: [0],
      revision: 2,
    });

    // A reused key with different content is rejected.
    expect(await send("P2", "e3", "e1", answer([2], 1))).toMatchObject({
      ok: false,
      error: { code: "PULSE_IDEMPOTENCY_CONFLICT" },
    });
  });

  it("never loses or double-counts answers racing a pause, a slide change and closure", async () => {
    // Half the participants pass validation, then wait at the gate just before the
    // atomic write while the quiz changes. Their write must see the change.
    const real = createPulseResponseStore({ keyPrefix: prefix });
    let release = () => {};
    let waiting = 0;
    let gate = Promise.resolve();
    const gated: PulseResponseStore = {
      ...real,
      submit: async (input) => {
        if (Number(input.participantId.replace(/\D/g, "")) % 2) {
          waiting += 1;
          await gate;
        }
        return real.submit(input);
      },
    };
    const quizId = randomUUID();
    const { service, store, scoring } = setup({ responseStore: gated });
    const redis = await getRedis();
    const ids = Array.from({ length: 40 }, (_, i) => "P" + i);
    const evens = ids.filter((_, i) => i % 2 === 0).map((id) => "part-" + id);

    async function race(
      suffix: string,
      slideId: string,
      change: () => Promise<unknown>,
    ) {
      waiting = 0;
      gate = new Promise<void>((resolve) => (release = resolve));
      const acks = Promise.all(
        ids.map((id) =>
          service.handleSubmit(
            command(quizId, id + suffix, id + suffix, answer([1], 0, slideId)),
            participant(id),
          ),
        ),
      );
      // Every even write finishes before the change; every odd write follows it.
      while (
        waiting < ids.length / 2 ||
        (await store.readAll(quizId, slideId)).length < evens.length
      )
        await new Promise((resolve) => setTimeout(resolve, 5));
      await change();
      release();
      return acks;
    }
    const stored = async (slideId: string) =>
      (await store.readAll(quizId, slideId)).map((e) => e.participantId).sort();
    const rejections = (acks: PulseAck[]) =>
      acks.flatMap((ack, i) => (i % 2 && !ack.ok ? [ack.error.code] : []));

    // Pause.
    await setState(quizId);
    const paused = await race("-a", "q1", () =>
      setState(quizId, { answerWindow: window({ paused: true }) }),
    );
    expect(paused.filter((_, i) => i % 2 === 0).every((ack) => ack.ok)).toBe(
      true,
    );
    expect(rejections(paused)).toEqual(Array(20).fill("PULSE_QUIZ_PAUSED"));
    expect(await stored("q1")).toEqual([...evens].sort());

    // Slide change.
    await setState(quizId, {
      activeSlideId: "q2",
      answerWindow: window({ slideId: "q2", generation: 2 }),
    });
    const moved = await race("-b", "q2", () =>
      redis.hSet(pulseLiveStateKey(quizId, prefix), {
        source: JSON.stringify({
          status: "live",
          activeSlideId: "q3",
          answerWindow: window({ slideId: "q3", generation: 3 }),
        }),
      }),
    );
    expect(rejections(moved)).toEqual(Array(20).fill("PULSE_SLIDE_CHANGED"));
    expect(await stored("q2")).toEqual([...evens].sort());

    // Closure: the scored answers are exactly the accepted ones, each once.
    const closed = await race("-c", "q3", async () => {
      expect(
        await service.closeResponses({
          quizId,
          slideId: "q3",
          generation: 3,
          reason: "presenter",
        }),
      ).toMatchObject({ ok: true, status: "finalized", respondents: 20 });
    });
    expect(rejections(closed)).toEqual(
      Array(20).fill("PULSE_DEADLINE_EXPIRED"),
    );
    expect(scoring.calls).toHaveLength(1);
    expect(
      scoring.calls[0].responses.map((r) => r.participantId).sort(),
    ).toEqual([...evens].sort());
  });

  it("never reports false success and never scores twice when Redis or MongoDB fail", async () => {
    const quizId = randomUUID();
    const healthy = setup();
    await setState(quizId);
    const real = createPulseResponseStore({ keyPrefix: prefix });

    // The write commits but its reply is lost: the wrapper reconciles from the stored entry.
    const lostReply: PulseResponseStore = {
      ...real,
      submit: async (input) => {
        await real.submit(input);
        throw new Error("connection reset");
      },
    };
    const flaky = setup({ responseStore: lostReply });
    expect(
      await flaky.service.handleSubmit(
        command(quizId, "r1", "k1", answer([1])),
        participant("P1"),
      ),
    ).toMatchObject({ ok: true, replayed: true, result: { revision: 1 } });
    expect(
      await healthy.service.handleSubmit(
        command(quizId, "r2", "k1", answer([1])),
        participant("P1"),
      ),
    ).toMatchObject({ ok: true, replayed: true, result: { revision: 1 } });

    // The write fails before reaching Redis: the outcome is uncertain, never success.
    const down: PulseResponseStore = {
      ...real,
      submit: async () => {
        throw new Error("Redis unavailable");
      },
    };
    const broken = setup({ responseStore: down });
    expect(
      await broken.service.handleSubmit(
        command(quizId, "r3", "k3", answer([2])),
        participant("P2"),
      ),
    ).toMatchObject({ ok: false, error: { code: "PULSE_COMMAND_UNCERTAIN" } });
    expect(await real.readEntry(quizId, "q1", "part-P2")).toBeNull();

    // Live state unreadable: a retryable failure, and the same key works afterwards.
    const noState = setup({
      responseStore: {
        ...real,
        loadState: async () => Promise.reject(new Error("timeout")),
      },
    });
    expect(
      await noState.service.handleSubmit(
        command(quizId, "r4", "k4", answer([2])),
        participant("P3"),
      ),
    ).toMatchObject({
      ok: false,
      error: { code: "PULSE_REALTIME_UNAVAILABLE", retryable: true },
    });
    expect(
      await healthy.service.handleSubmit(
        command(quizId, "r5", "k4", answer([2])),
        participant("P3"),
      ),
    ).toMatchObject({ ok: true, replayed: false });

    // MongoDB down while checking membership: nothing is written.
    const noMongo = setup({
      participantResolver: async () => {
        throw new Error("MongoDB unavailable");
      },
    });
    expect(
      await noMongo.service.handleSubmit(
        command(quizId, "r6", "k6", answer([2])),
        participant("P4"),
      ),
    ).toMatchObject({
      ok: false,
      error: { code: "PULSE_REALTIME_UNAVAILABLE" },
    });
    expect(await real.readEntry(quizId, "q1", "part-P4")).toBeNull();

    // MongoDB fails while saving final answers, then scoring fails once.
    healthy.repo.failNext();
    const failedSave = await healthy.service.closeResponses({
      quizId,
      slideId: "q1",
      generation: 1,
      reason: "presenter",
    });
    expect(failedSave).toMatchObject({ ok: false, status: "failed" });
    expect(healthy.scoring.calls).toHaveLength(0);
    // The slide stays locked while the close is unfinished.
    expect(
      await healthy.service.handleSubmit(
        command(quizId, "r7", "k7", answer([1])),
        participant("P5"),
      ),
    ).toMatchObject({ ok: false, error: { code: "PULSE_DEADLINE_EXPIRED" } });

    healthy.scoring.failNext();
    expect(
      await healthy.service.closeResponses({
        quizId,
        slideId: "q1",
        generation: 1,
        reason: "timer_expired",
      }),
    ).toMatchObject({ ok: false, status: "failed" });
    expect(
      await healthy.service.closeResponses({
        quizId,
        slideId: "q1",
        generation: 1,
        reason: "timer_expired",
      }),
    ).toMatchObject({
      ok: true,
      status: "finalized",
      respondents: 2,
      reason: "presenter",
    });
    await healthy.service.closeResponses({
      quizId,
      slideId: "q1",
      generation: 1,
      reason: "slide_transition",
    });
    expect(healthy.scoring.calls).toHaveLength(1);
    expect(healthy.repo.saved.size).toBe(2);
  });

  it("ignores a stale expiry callback from an older activation", async () => {
    const quizId = randomUUID();
    const { service, scoring } = setup();
    await setState(quizId, { answerWindow: window({ generation: 4 }) });
    expect(
      await service.closeResponses({
        quizId,
        slideId: "q1",
        generation: 3,
        reason: "timer_expired",
      }),
    ).toEqual({ ok: false, status: "stale" });
    expect(
      await service.handleSubmit(
        command(quizId, "r", "k", answer([1])),
        participant("P1"),
      ),
    ).toMatchObject({ ok: true });
    expect(scoring.calls).toHaveLength(0);
  });

  it("rate-limits one participant without affecting others", async () => {
    const quizId = randomUUID();
    const { service } = setup({ rateLimit: { limit: 3, windowMs: 10_000 } });
    await setState(quizId, {
      answerWindow: window({ allowAnswerEditing: true }),
    });
    const acks: PulseAck[] = [];
    for (let i = 0; i < 4; i += 1)
      acks.push(
        await service.handleSubmit(
          command(quizId, "r" + i, "k1", answer([1])),
          participant("P1"),
        ),
      );
    expect(acks.slice(0, 3).every((ack) => ack.ok)).toBe(true);
    expect(acks[3]).toMatchObject({
      ok: false,
      error: { code: "PULSE_RATE_LIMITED" },
    });
    expect(
      await service.handleSubmit(
        command(quizId, "other", "k1", answer([1])),
        participant("P2"),
      ),
    ).toMatchObject({ ok: true });
  });

  it("returns a participant's own answer privately and marks it locked after closure", async () => {
    const quizId = randomUUID();
    const { service } = setup();
    await setState(quizId, {
      answerWindow: window({ allowAnswerEditing: true }),
    });
    await service.handleSubmit(
      command(quizId, "r", "k", answer([2])),
      participant("P1"),
    );
    const read = () =>
      service.getParticipantResponse({
        quizId,
        slideId: "q1",
        participantId: "part-P1",
      });
    expect(await read()).toMatchObject({
      selectedOptions: [2],
      revision: 1,
      locked: false,
    });
    await service.closeResponses({
      quizId,
      slideId: "q1",
      generation: 1,
      reason: "presenter",
    });
    expect(await read()).toMatchObject({ locked: true });
    expect(
      await service.getParticipantResponse({
        quizId,
        slideId: "q1",
        participantId: "part-P2",
      }),
    ).toBeNull();
  });

  it("handles a burst from distinct participants with duplicates and late arrivals", async () => {
    const quizId = randomUUID();
    const { service, store, scoring } = setup();
    await setState(quizId, {
      answerWindow: window({ optionCount: 4, multipleAnswers: true }),
    });
    const participants = Array.from({ length: 300 }, (_, i) => "B" + i);
    const send = (id: string, request: string) =>
      service.handleSubmit(
        command(
          quizId,
          request,
          id + "-key",
          answer([Number(id.slice(1)) % 4]),
        ),
        participant(id),
      );

    const burst = await Promise.all([
      ...participants.map((id) => send(id, id + "-1")),
      // Every sixth participant retries at the same time (lost reply).
      ...participants
        .filter((_, i) => i % 6 === 0)
        .map((id) => send(id, id + "-2")),
    ]);
    await service.closeResponses({
      quizId,
      slideId: "q1",
      generation: 1,
      reason: "timer_expired",
    });
    const late = await Promise.all(
      Array.from({ length: 30 }, (_, i) =>
        service.handleSubmit(
          command(quizId, "late" + i, "late" + i, answer([0])),
          participant("L" + i),
        ),
      ),
    );

    const report = {
      attempts: burst.length + late.length,
      accepted: burst.filter((ack) => ack.ok && !ack.replayed).length,
      duplicates: burst.filter((ack) => ack.ok && ack.replayed).length,
      inProgress: burst.filter(
        (ack) => !ack.ok && ack.error.code === "PULSE_COMMAND_IN_PROGRESS",
      ).length,
      rejected: late.filter((ack) => !ack.ok).length,
      stored: (await store.readAll(quizId, "q1")).length,
      scored: scoring.calls[0]?.responses.length ?? 0,
    };
    console.info("Pulse 5.3 burst report", report);
    expect(report.accepted).toBe(300);
    expect(report.duplicates + report.inProgress).toBe(50);
    expect(report.rejected).toBe(30);
    expect(report.stored).toBe(300);
    expect(report.scored).toBe(300);
    expect(scoring.calls).toHaveLength(1);
  });

  it("records the socket receipt time before membership checks and replies privately", async () => {
    const quizId = randomUUID();
    const http = createServer();
    const actor = participant("P1").actor;
    const { service, store } = setup({ keyPrefix: "pulse" });
    let membershipCalls = 0;
    const server = attachPulseSocketServer(http, {
      now,
      identityResolver: {
        resolveIdentity: async () => ({
          ok: true,
          identity: {
            kind: "user",
            userId: "u1",
            email: "p1@iitg.ac.in",
            authProvider: "microsoft",
            access: "Member",
          },
        }),
      },
      membershipResolver: {
        resolveViewer: async () => {
          membershipCalls += 1;
          // Time passes while membership is checked.
          if (membershipCalls > 1) clock += 5_000;
          return { ok: true, viewer: { quizId, actor, isPresenter: false } };
        },
      },
      handleCommand: (raw, viewer, context) =>
        service.handleSubmit(raw, viewer, context),
    });
    await setState(quizId, {}, "pulse");
    await new Promise<void>((resolve) => http.listen(0, "127.0.0.1", resolve));
    const client = io(
      "http://127.0.0.1:" + (http.address() as AddressInfo).port,
      {
        path: "/api/pulse/socket",
        transports: ["websocket"],
      },
    );
    try {
      const send = (type: string, message: Record<string, unknown>) =>
        new Promise<PulseAck>((resolve) => {
          client.once("pulse.ack", resolve);
          client.emit(type, { type, quizId, ...message });
        });
      expect(await send("pulse.join", { requestId: "join" })).toMatchObject({
        ok: true,
      });
      clock = START + 18_000;
      const ack = await send("pulse.command", {
        requestId: "submit",
        idempotencyKey: "k1",
        command: "participant.submit",
        payload: answer([1]),
      });
      // Received at 18 s, before the 20 s deadline, though checked at 23 s.
      expect(ack).toMatchObject({ ok: true, result: { revision: 1 } });
      expect(await store.readEntry(quizId, "q1", "part-P1")).toBeNull();
      expect(
        await createPulseResponseStore().readEntry(quizId, "q1", "part-P1"),
      ).toMatchObject({ receivedAt: START + 18_000 });
    } finally {
      client.disconnect();
      await server.close();
      const redis = await getRedis();
      const keys = await redis.keys("pulse:{" + quizId + "}:*");
      if (keys.length) await redis.del(keys);
    }
  });
});
