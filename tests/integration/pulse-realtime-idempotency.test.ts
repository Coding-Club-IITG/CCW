import { randomUUID } from "node:crypto";
import { describe, expect, it, vi } from "vitest";

import {
  INVALID_PULSE_CLIENT_FIXTURES,
  INVALID_PULSE_SERVER_FIXTURES,
  PULSE_TEST_ACTORS,
  PULSE_TEST_QUIZ_A,
  PULSE_TEST_QUIZ_B,
  VALID_PULSE_FIXTURES,
} from "@/lib/pulse/realtime/fixtures";
import {
  createPulseCommandHandler,
  type PulseAuthDecision,
} from "@/lib/pulse/realtime/commandHandler";
import {
  buildIdempotencyKey,
  createRedisIdempotencyStore,
} from "@/lib/pulse/realtime/idempotencyStore";
import {
  evaluateVersionContinuity,
  makePulseRealtimeError,
  parsePulseMessage,
  pulseClientMessageSchema,
  pulseServerMessageSchema,
  type PulseCounterIncrementedEvent,
} from "@/lib/pulse/realtime/protocol";
import {
  TEST_COUNTER_COMMAND,
  createTestCounterService,
  testCounterIncrementPayloadSchema,
} from "@/lib/pulse/realtime/testCounter";
import { getRedis } from "@/lib/redis";

async function withIsolatedRedis(
  run: (ctx: {
    keyPrefix: string;
    trackReady: (redis: Awaited<ReturnType<typeof getRedis>>) => void;
  }) => Promise<void>,
) {
  const keyPrefix = `pulse:test-cmd:${randomUUID()}`;
  let redisReady: Awaited<ReturnType<typeof getRedis>> | null = null;
  try {
    await run({
      keyPrefix,
      trackReady: (redis) => {
        redisReady = redis;
      },
    });
  } finally {
    if (redisReady) {
      const keys = await (
        redisReady as Awaited<ReturnType<typeof getRedis>>
      ).keys(`${keyPrefix}:*`);
      if (keys.length) {
        await (redisReady as Awaited<ReturnType<typeof getRedis>>).del(keys);
      }
    }
  }
}

describe("Pulse Phase 4.1 integration tests (protocol, fixtures, and Redis)", () => {
  it("validates shared fixtures and handles gap vs private/filtered catch-up without leaking restricted data", () => {
    expect(
      parsePulseMessage(pulseServerMessageSchema, VALID_PULSE_FIXTURES.snapshot)
        .ok,
    ).toBe(true);
    expect(
      parsePulseMessage(
        pulseServerMessageSchema,
        VALID_PULSE_FIXTURES.quizStateChangedEvent,
      ).ok,
    ).toBe(true);
    expect(
      parsePulseMessage(
        pulseClientMessageSchema,
        VALID_PULSE_FIXTURES.commandR1K1,
      ).ok,
    ).toBe(true);

    // Uncertain gap: version 13 arrives after 11 -> request fresh authorized snapshot.
    expect(
      evaluateVersionContinuity({
        lastVersion: VALID_PULSE_FIXTURES.quizStateChangedEvent.version,
        incomingVersion: VALID_PULSE_FIXTURES.gapEventV13AfterV11.version,
      }),
    ).toEqual({
      action: "snapshot_required",
      reason: "gap_detected",
      lastVersion: 11,
      incomingVersion: 13,
    });

    // Filtered event: host-only v12 skipped; participant catches up cleanly to v13.
    const filtered = VALID_PULSE_FIXTURES.filteredCatchUpEventV13;
    expect(
      evaluateVersionContinuity({
        lastVersion: VALID_PULSE_FIXTURES.quizStateChangedEvent.version,
        incomingVersion: filtered.version,
        prevVisibleVersion: filtered.prevVisibleVersion,
      }),
    ).toEqual({
      action: "apply",
      nextVersion: 13,
      privateGapSkipped: true,
    });
    expect(JSON.stringify(filtered)).not.toContain("e12");

    // All malformed, unsupported, incomplete, and server-only-field packets are rejected.
    for (const fixture of INVALID_PULSE_CLIENT_FIXTURES) {
      expect(
        parsePulseMessage(pulseClientMessageSchema, fixture.value).ok,
      ).toBe(false);
    }
    for (const fixture of INVALID_PULSE_SERVER_FIXTURES) {
      expect(
        parsePulseMessage(pulseServerMessageSchema, fixture.value).ok,
      ).toBe(false);
    }
  });

  it("drops the first ack, deduplicates simultaneous retries in Redis, rejects conflict, and allows a new key", async () => {
    await withIsolatedRedis(async ({ keyPrefix, trackReady }) => {
      const store = createRedisIdempotencyStore();
      const broadcasts: PulseCounterIncrementedEvent[] = [];
      let release!: () => void;
      const gate = new Promise<void>((resolve) => {
        release = resolve;
      });

      const counter = createTestCounterService({
        store,
        keyPrefix,
        retentionSeconds: 120,
        waitTimeoutMs: 2_000,
        pollIntervalMs: 20,
        authorize: async () => ({ ok: true }),
        broadcast: (event) => {
          broadcasts.push(event);
        },
        afterCommit: async () => {
          await gate;
        },
      });

      // Simulate dropped reply on r1/k1 while r2/k1 and r3/k1 arrive concurrently.
      const p1 = counter.handleCommand(
        VALID_PULSE_FIXTURES.commandR1K1,
        PULSE_TEST_ACTORS.P1,
      );
      const p2 = counter.handleCommand(
        VALID_PULSE_FIXTURES.commandRetryR2K1,
        PULSE_TEST_ACTORS.P1,
      );
      const p3 = counter.handleCommand(
        { ...VALID_PULSE_FIXTURES.commandR1K1, requestId: "r3-dup" },
        PULSE_TEST_ACTORS.P1,
      );
      await new Promise((resolve) => setTimeout(resolve, 100));
      release();

      const [ack1, ack2, ack3] = await Promise.all([p1, p2, p3]);
      if (ack1.ok) trackReady(await getRedis());
      expect(ack1).toMatchObject({
        ok: true,
        requestId: "r1",
        idempotencyKey: "k1",
        replayed: false,
        version: 1,
        result: { value: 1, delta: 1 },
      });
      expect(ack2).toMatchObject({
        ok: true,
        requestId: "r2",
        idempotencyKey: "k1",
        replayed: true,
        version: 1,
        result: { value: 1, delta: 1 },
      });
      expect(ack3).toMatchObject({
        ok: true,
        requestId: "r3-dup",
        idempotencyKey: "k1",
        replayed: true,
        version: 1,
        result: { value: 1, delta: 1 },
      });
      expect(counter.getMutationCount()).toBe(1);
      expect(broadcasts).toHaveLength(1);

      // Third logical attempt reusing k1 with a different payload fails.
      const conflict = await counter.handleCommand(
        VALID_PULSE_FIXTURES.commandConflictR3K1,
        PULSE_TEST_ACTORS.P1,
      );
      expect(conflict).toMatchObject({
        ok: false,
        requestId: "r3",
        idempotencyKey: "k1",
        error: { code: "PULSE_IDEMPOTENCY_CONFLICT", retryable: false },
      });
      expect(counter.getMutationCount()).toBe(1);
      expect(broadcasts).toHaveLength(1);

      // New key k2 performs a valid second increment.
      const next = await counter.handleCommand(
        VALID_PULSE_FIXTURES.commandNewActionR4K2,
        PULSE_TEST_ACTORS.P1,
      );
      expect(next).toMatchObject({
        ok: true,
        requestId: "r4",
        idempotencyKey: "k2",
        replayed: false,
        version: 2,
        result: { value: 2, delta: 1 },
      });
      expect(counter.getMutationCount()).toBe(2);
      expect(broadcasts).toHaveLength(2);

      // Verify retention TTL is persisted in Redis.
      const redis = await getRedis();
      trackReady(redis);
      const key = buildIdempotencyKey(
        {
          quizId: PULSE_TEST_QUIZ_A,
          actor: PULSE_TEST_ACTORS.P1,
          command: TEST_COUNTER_COMMAND,
          idempotencyKey: "k1",
        },
        keyPrefix,
      );
      const ttl = await redis.ttl(key);
      expect(ttl).toBeGreaterThan(0);
      expect(ttl).toBeLessThanOrEqual(120);
    });
  });

  it("isolates scopes across quiz A/B, actors H/P1/P2, and operations, and rechecks auth before replay", async () => {
    await withIsolatedRedis(async ({ keyPrefix, trackReady }) => {
      const store = createRedisIdempotencyStore();
      let allowed = true;
      const authorize = vi.fn(
        async (): Promise<PulseAuthDecision> =>
          allowed
            ? { ok: true }
            : {
                ok: false,
                error: makePulseRealtimeError(
                  "PULSE_NOT_AUTHORIZED",
                  "Access revoked.",
                ),
              },
      );
      const counter = createTestCounterService({
        store,
        keyPrefix,
        retentionSeconds: 120,
        authorize,
      });

      // Spoofed userId is rejected before auth or Redis reservation.
      const spoofed = await counter.handleCommand(
        { ...VALID_PULSE_FIXTURES.commandR1K1, userId: "H" },
        PULSE_TEST_ACTORS.P1,
      );
      expect(spoofed).toMatchObject({
        ok: false,
        error: { code: "PULSE_INVALID_MESSAGE", retryable: false },
      });
      expect(authorize).not.toHaveBeenCalled();

      // Same key k1 is independent across P1, P2, H on quiz A and P1 on quiz B.
      const aP1 = await counter.handleCommand(
        VALID_PULSE_FIXTURES.commandR1K1,
        PULSE_TEST_ACTORS.P1,
      );
      expect(aP1).toMatchObject({ ok: true, replayed: false });
      trackReady(await getRedis());
      const aP2 = await counter.handleCommand(
        { ...VALID_PULSE_FIXTURES.commandR1K1, requestId: "r-p2" },
        PULSE_TEST_ACTORS.P2,
      );
      const aH = await counter.handleCommand(
        { ...VALID_PULSE_FIXTURES.commandR1K1, requestId: "r-h" },
        PULSE_TEST_ACTORS.H,
      );
      const bP1 = await counter.handleCommand(
        {
          ...VALID_PULSE_FIXTURES.commandR1K1,
          quizId: PULSE_TEST_QUIZ_B,
          requestId: "r-b1",
        },
        PULSE_TEST_ACTORS.P1,
      );
      expect([aP1, aP2, aH, bP1].every((a) => a.ok && !a.replayed)).toBe(true);
      expect(counter.getState(PULSE_TEST_QUIZ_A).value).toBe(3);
      expect(counter.getState(PULSE_TEST_QUIZ_B).value).toBe(1);

      // Revoking permissions blocks replay of cached outcome.
      allowed = false;
      const denied = await counter.handleCommand(
        VALID_PULSE_FIXTURES.commandRetryR2K1,
        PULSE_TEST_ACTORS.P1,
      );
      expect(denied).toMatchObject({
        ok: false,
        requestId: "r2",
        error: { code: "PULSE_NOT_AUTHORIZED", retryable: false },
      });

      // Different operation names produce distinct Redis keys.
      expect(
        buildIdempotencyKey(
          {
            quizId: PULSE_TEST_QUIZ_A,
            actor: PULSE_TEST_ACTORS.P1,
            command: "counter.increment",
            idempotencyKey: "k1",
          },
          keyPrefix,
        ),
      ).not.toBe(
        buildIdempotencyKey(
          {
            quizId: PULSE_TEST_QUIZ_A,
            actor: PULSE_TEST_ACTORS.P1,
            command: "counter.reset",
            idempotencyKey: "k1",
          },
          keyPrefix,
        ),
      );
    });
  });

  it("handles pending timeout, uncertain write reconciliation, retryable release, and deterministic failure caching in Redis", async () => {
    await withIsolatedRedis(async ({ keyPrefix, trackReady }) => {
      const store = createRedisIdempotencyStore();

      // 1. Pending timeout -> PULSE_COMMAND_IN_PROGRESS.
      let release!: () => void;
      const gate = new Promise<void>((resolve) => {
        release = resolve;
      });
      const slowCounter = createTestCounterService({
        store,
        keyPrefix: `${keyPrefix}:pending`,
        retentionSeconds: 120,
        waitTimeoutMs: 60,
        pollIntervalMs: 15,
        authorize: async () => ({ ok: true }),
        afterCommit: async () => {
          await gate;
        },
      });
      const first = slowCounter.handleCommand(
        VALID_PULSE_FIXTURES.commandR1K1,
        PULSE_TEST_ACTORS.P1,
      );
      const pending = await slowCounter.handleCommand(
        VALID_PULSE_FIXTURES.commandRetryR2K1,
        PULSE_TEST_ACTORS.P1,
      );
      release();
      if (!pending.ok && pending.error.code === "PULSE_COMMAND_IN_PROGRESS") {
        trackReady(await getRedis());
      }
      expect(pending).toMatchObject({
        ok: false,
        error: { code: "PULSE_COMMAND_IN_PROGRESS", retryable: true },
      });
      expect(await first).toMatchObject({ ok: true, version: 1 });

      // 2. Crash after commit -> reconciled from Phase 4.3 hook without reapplying.
      const crashCounter = createTestCounterService({
        store,
        keyPrefix: `${keyPrefix}:reconcile`,
        retentionSeconds: 120,
        authorize: async () => ({ ok: true }),
        afterCommit: async () => {
          throw new Error("Simulated crash after commit");
        },
      });
      const reconciled = await crashCounter.handleCommand(
        VALID_PULSE_FIXTURES.commandR1K1,
        PULSE_TEST_ACTORS.P1,
      );
      expect(reconciled).toMatchObject({
        ok: true,
        replayed: true,
        version: 1,
        result: { value: 1, delta: 1 },
      });
      expect(crashCounter.getMutationCount()).toBe(1);

      // 3. Retryable uncommitted failure releases Redis key; deterministic failure is cached.
      let attempt = 0;
      const failHandler = createPulseCommandHandler({
        command: TEST_COUNTER_COMMAND,
        payloadSchema: testCounterIncrementPayloadSchema,
        store,
        keyPrefix: `${keyPrefix}:failures`,
        retentionSeconds: 120,
        authorize: async () => ({ ok: true }),
        execute: async () => {
          attempt += 1;
          if (attempt === 1) {
            return {
              ok: false,
              committed: false,
              error: makePulseRealtimeError(
                "PULSE_REALTIME_UNAVAILABLE",
                "Temporary blip.",
              ),
            };
          }
          return {
            ok: false,
            committed: false,
            error: makePulseRealtimeError(
              "PULSE_VERSION_CONFLICT",
              "Version mismatch.",
              { retryable: false },
            ),
          };
        },
      });
      expect(
        await failHandler(
          VALID_PULSE_FIXTURES.commandR1K1,
          PULSE_TEST_ACTORS.P1,
        ),
      ).toMatchObject({
        ok: false,
        error: { code: "PULSE_REALTIME_UNAVAILABLE", retryable: true },
      });
      expect(
        await failHandler(
          VALID_PULSE_FIXTURES.commandRetryR2K1,
          PULSE_TEST_ACTORS.P1,
        ),
      ).toMatchObject({
        ok: false,
        replayed: false,
        error: { code: "PULSE_VERSION_CONFLICT" },
      });
      expect(
        await failHandler(
          { ...VALID_PULSE_FIXTURES.commandR1K1, requestId: "r3" },
          PULSE_TEST_ACTORS.P1,
        ),
      ).toMatchObject({
        ok: false,
        requestId: "r3",
        replayed: true,
        error: { code: "PULSE_VERSION_CONFLICT" },
      });
      expect(attempt).toBe(2);
    });
  });
});
