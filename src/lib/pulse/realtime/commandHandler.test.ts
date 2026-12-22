import { describe, expect, it, vi } from "vitest";

import {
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
  type PulseIdempotencyRecord,
  type PulseIdempotencyStore,
} from "@/lib/pulse/realtime/idempotencyStore";
import {
  makePulseRealtimeError,
  type PulseCounterIncrementedEvent,
} from "@/lib/pulse/realtime/protocol";
import {
  TEST_COUNTER_COMMAND,
  createTestCounterService,
  testCounterIncrementPayloadSchema,
} from "@/lib/pulse/realtime/testCounter";

/** Faithful in-memory stand-in mirroring the Redis Lua script semantics for deterministic unit tests. */
function createMemoryIdempotencyStore(): PulseIdempotencyStore {
  const records = new Map<string, PulseIdempotencyRecord>();

  const settle = (
    key: string,
    ownerToken: string,
    payloadHash: string,
    next: PulseIdempotencyRecord,
    allowReconcile = false,
  ) => {
    const existing = records.get(key);
    if (!existing || existing.payloadHash !== payloadHash) return false;
    if (existing.status === "pending" && existing.ownerToken === ownerToken) {
      records.set(key, next);
      return true;
    }
    if (
      allowReconcile &&
      (existing.status === "pending" || existing.status === "uncertain")
    ) {
      records.set(key, next);
      return true;
    }
    return false;
  };

  return {
    async reserveOrGet({ key, payloadHash, ownerToken, nowMs, leaseExpiresAt }) {
      const existing = records.get(key);
      if (!existing) {
        records.set(key, {
          status: "pending",
          payloadHash,
          ownerToken,
          startedAt: nowMs,
          leaseExpiresAt,
        });
        return { state: "reserved" };
      }
      if (existing.payloadHash !== payloadHash) return { state: "conflict" };
      if (existing.status === "completed") {
        return { state: "completed", record: structuredClone(existing) };
      }
      if (existing.status === "failed") {
        return { state: "failed", record: structuredClone(existing) };
      }
      if (existing.status === "uncertain") {
        return { state: "uncertain", record: structuredClone(existing) };
      }
      if (nowMs >= existing.leaseExpiresAt) {
        return { state: "pending_expired", record: structuredClone(existing) };
      }
      return { state: "pending", record: structuredClone(existing) };
    },
    async get(key) {
      const existing = records.get(key);
      return existing ? structuredClone(existing) : null;
    },
    async complete({
      key,
      ownerToken,
      payloadHash,
      outcome,
      completedAt,
      allowReconcile,
    }) {
      return settle(
        key,
        ownerToken,
        payloadHash,
        { status: "completed", payloadHash, outcome, completedAt },
        allowReconcile,
      );
    },
    async fail({ key, ownerToken, payloadHash, error, completedAt }) {
      return settle(key, ownerToken, payloadHash, {
        status: "failed",
        payloadHash,
        error,
        completedAt,
      });
    },
    async markUncertain({ key, ownerToken, payloadHash, updatedAt }) {
      return settle(key, ownerToken, payloadHash, {
        status: "uncertain",
        payloadHash,
        updatedAt,
      });
    },
    async release({ key, ownerToken }) {
      const existing = records.get(key);
      if (
        existing &&
        existing.status === "pending" &&
        existing.ownerToken === ownerToken
      ) {
        records.delete(key);
        return true;
      }
      return false;
    },
  };
}

describe("Pulse realtime command handler & idempotency", () => {
  it("handles dropped ack r1/k1, retry r2/k1, conflict r3/k1, and new action r4/k2", async () => {
    const store = createMemoryIdempotencyStore();
    const broadcasts: PulseCounterIncrementedEvent[] = [];
    const authorize = vi.fn(async (): Promise<PulseAuthDecision> => ({ ok: true }));
    const counter = createTestCounterService({
      store,
      authorize,
      broadcast: (event) => {
        broadcasts.push(event);
      },
      keyPrefix: "pulse:test-cmd",
    });

    // Attempt 1 (r1, k1): server commits & broadcasts, simulate dropped reply to client.
    const first = await counter.handleCommand(
      VALID_PULSE_FIXTURES.commandR1K1,
      PULSE_TEST_ACTORS.P1,
    );
    expect(first).toMatchObject({
      type: "pulse.ack",
      ok: true,
      requestId: "r1",
      idempotencyKey: "k1",
      replayed: false,
      version: 1,
      result: { value: 1, delta: 1 },
    });

    // Attempt 2 (r2, k1): retry with new requestId, same key & payload.
    const retry = await counter.handleCommand(
      VALID_PULSE_FIXTURES.commandRetryR2K1,
      PULSE_TEST_ACTORS.P1,
    );
    expect(retry).toMatchObject({
      type: "pulse.ack",
      ok: true,
      requestId: "r2",
      idempotencyKey: "k1",
      replayed: true,
      version: 1,
      result: { value: 1, delta: 1 },
    });
    expect(counter.getMutationCount()).toBe(1);
    expect(broadcasts).toHaveLength(1);

    // Attempt 3 (r3, k1): same key with different payload MUST fail.
    const conflict = await counter.handleCommand(
      VALID_PULSE_FIXTURES.commandConflictR3K1,
      PULSE_TEST_ACTORS.P1,
    );
    expect(conflict).toMatchObject({
      type: "pulse.ack",
      ok: false,
      requestId: "r3",
      idempotencyKey: "k1",
      error: {
        code: "PULSE_IDEMPOTENCY_CONFLICT",
        retryable: false,
      },
    });
    expect(counter.getState(PULSE_TEST_QUIZ_A).value).toBe(1);
    expect(counter.getMutationCount()).toBe(1);
    expect(broadcasts).toHaveLength(1);

    // Attempt 4 (r4, k2): new action with new key increments again.
    const next = await counter.handleCommand(
      VALID_PULSE_FIXTURES.commandNewActionR4K2,
      PULSE_TEST_ACTORS.P1,
    );
    expect(next).toMatchObject({
      type: "pulse.ack",
      ok: true,
      requestId: "r4",
      idempotencyKey: "k2",
      replayed: false,
      version: 2,
      result: { value: 2, delta: 1 },
    });
    expect(counter.getMutationCount()).toBe(2);
    expect(broadcasts).toHaveLength(2);
  });

  it("executes once and broadcasts once under simultaneous concurrent retries", async () => {
    const store = createMemoryIdempotencyStore();
    const broadcasts: PulseCounterIncrementedEvent[] = [];
    let releaseExecution!: () => void;
    const gate = new Promise<void>((resolve) => {
      releaseExecution = resolve;
    });

    const counter = createTestCounterService({
      store,
      authorize: async () => ({ ok: true }),
      broadcast: (event) => {
        broadcasts.push(event);
      },
      waitTimeoutMs: 1_000,
      pollIntervalMs: 10,
      afterCommit: async () => {
        await gate;
      },
    });

    const p1 = counter.handleCommand(
      VALID_PULSE_FIXTURES.commandR1K1,
      PULSE_TEST_ACTORS.P1,
    );
    const p2 = counter.handleCommand(
      VALID_PULSE_FIXTURES.commandRetryR2K1,
      PULSE_TEST_ACTORS.P1,
    );
    const p3 = counter.handleCommand(
      { ...VALID_PULSE_FIXTURES.commandR1K1, requestId: "r3" },
      PULSE_TEST_ACTORS.P1,
    );

    // Let concurrent requests hit the store while first is still running.
    await new Promise((resolve) => setTimeout(resolve, 30));
    releaseExecution();

    const [a1, a2, a3] = await Promise.all([p1, p2, p3]);
    expect(a1).toMatchObject({ ok: true, requestId: "r1", replayed: false });
    expect(a2).toMatchObject({
      ok: true,
      requestId: "r2",
      replayed: true,
      result: { value: 1, delta: 1 },
    });
    expect(a3).toMatchObject({
      ok: true,
      requestId: "r3",
      replayed: true,
      result: { value: 1, delta: 1 },
    });
    expect(counter.getMutationCount()).toBe(1);
    expect(broadcasts).toHaveLength(1);
  });

  it("returns PULSE_COMMAND_IN_PROGRESS when a concurrent attempt does not finish before waitTimeoutMs", async () => {
    const store = createMemoryIdempotencyStore();
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });

    const counter = createTestCounterService({
      store,
      authorize: async () => ({ ok: true }),
      waitTimeoutMs: 30,
      pollIntervalMs: 10,
      afterCommit: async () => {
        await gate;
      },
    });

    const first = counter.handleCommand(
      VALID_PULSE_FIXTURES.commandR1K1,
      PULSE_TEST_ACTORS.P1,
    );
    const second = await counter.handleCommand(
      VALID_PULSE_FIXTURES.commandRetryR2K1,
      PULSE_TEST_ACTORS.P1,
    );
    expect(second).toMatchObject({
      ok: false,
      requestId: "r2",
      error: { code: "PULSE_COMMAND_IN_PROGRESS", retryable: true },
    });

    release();
    expect(await first).toMatchObject({ ok: true, version: 1 });
  });

  it("rechecks authorization before returning a cached result", async () => {
    const store = createMemoryIdempotencyStore();
    let allowed = true;
    const authorize = vi.fn(async (): Promise<PulseAuthDecision> =>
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

    const counter = createTestCounterService({ store, authorize });
    expect(
      await counter.handleCommand(
        VALID_PULSE_FIXTURES.commandR1K1,
        PULSE_TEST_ACTORS.P1,
      ),
    ).toMatchObject({ ok: true });

    // Revoke permission before retry r2/k1.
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
    expect(authorize).toHaveBeenCalledTimes(2);
  });

  it("scopes idempotency keys separately by quiz, actor, and operation", async () => {
    const store = createMemoryIdempotencyStore();
    const counter = createTestCounterService({
      store,
      authorize: async () => ({ ok: true }),
    });

    // Same key k1 across P1 (participant), P2 (guest), H (host) on quiz A, and P1 on quiz B.
    const rP1A = await counter.handleCommand(
      VALID_PULSE_FIXTURES.commandR1K1,
      PULSE_TEST_ACTORS.P1,
    );
    const rP2A = await counter.handleCommand(
      { ...VALID_PULSE_FIXTURES.commandR1K1, requestId: "r-p2" },
      PULSE_TEST_ACTORS.P2,
    );
    const rHA = await counter.handleCommand(
      { ...VALID_PULSE_FIXTURES.commandR1K1, requestId: "r-h" },
      PULSE_TEST_ACTORS.H,
    );
    const rP1B = await counter.handleCommand(
      {
        ...VALID_PULSE_FIXTURES.commandR1K1,
        quizId: PULSE_TEST_QUIZ_B,
        requestId: "r-b",
      },
      PULSE_TEST_ACTORS.P1,
    );

    expect([rP1A, rP2A, rHA, rP1B].every((ack) => ack.ok && !ack.replayed)).toBe(
      true,
    );
    expect(counter.getState(PULSE_TEST_QUIZ_A).value).toBe(3);
    expect(counter.getState(PULSE_TEST_QUIZ_B).value).toBe(1);

    const kOp1 = buildIdempotencyKey({
      quizId: "A",
      actor: PULSE_TEST_ACTORS.P1,
      command: "counter.increment",
      idempotencyKey: "k1",
    });
    const kOp2 = buildIdempotencyKey({
      quizId: "A",
      actor: PULSE_TEST_ACTORS.P1,
      command: "counter.decrement",
      idempotencyKey: "k1",
    });
    expect(kOp1).not.toBe(kOp2);
  });

  it("rejects caller-supplied userId and malformed messages before auth or handler", async () => {
    const store = createMemoryIdempotencyStore();
    const authorize = vi.fn(async (): Promise<PulseAuthDecision> => ({ ok: true }));
    const counter = createTestCounterService({ store, authorize });

    const spoofed = await counter.handleCommand(
      { ...VALID_PULSE_FIXTURES.commandR1K1, userId: "H" },
      PULSE_TEST_ACTORS.P1,
    );
    expect(spoofed).toMatchObject({
      ok: false,
      requestId: "r1",
      error: { code: "PULSE_INVALID_MESSAGE", retryable: false },
    });
    expect(authorize).not.toHaveBeenCalled();
    expect(counter.getMutationCount()).toBe(0);
  });

  it("reconciles committed uncertain writes without blindly reapplying them", async () => {
    const store = createMemoryIdempotencyStore();
    const counter = createTestCounterService({
      store,
      authorize: async () => ({ ok: true }),
      afterCommit: async () => {
        throw new Error("Simulated crash after commit");
      },
    });

    // First attempt commits then crashes -> reconcile detects committed outcome!
    const recovered = await counter.handleCommand(
      VALID_PULSE_FIXTURES.commandR1K1,
      PULSE_TEST_ACTORS.P1,
    );
    expect(recovered).toMatchObject({
      ok: true,
      requestId: "r1",
      replayed: true,
      version: 1,
      result: { value: 1, delta: 1 },
    });
    expect(counter.getMutationCount()).toBe(1);

    // Retry reuses completed outcome without re-running execute.
    const retry = await counter.handleCommand(
      VALID_PULSE_FIXTURES.commandRetryR2K1,
      PULSE_TEST_ACTORS.P1,
    );
    expect(retry).toMatchObject({
      ok: true,
      requestId: "r2",
      replayed: true,
      version: 1,
    });
    expect(counter.getMutationCount()).toBe(1);
  });

  it("returns PULSE_COMMAND_UNCERTAIN and refuses to reapply when commit cannot be confirmed", async () => {
    const store = createMemoryIdempotencyStore();
    let calls = 0;
    const handler = createPulseCommandHandler({
      command: TEST_COUNTER_COMMAND,
      payloadSchema: testCounterIncrementPayloadSchema,
      store,
      authorize: async () => ({ ok: true }),
      execute: async () => {
        calls += 1;
        throw new Error("timeout");
      },
      reconcile: async () => ({ found: false }),
    });

    const first = await handler(
      VALID_PULSE_FIXTURES.commandR1K1,
      PULSE_TEST_ACTORS.P1,
    );
    const second = await handler(
      VALID_PULSE_FIXTURES.commandRetryR2K1,
      PULSE_TEST_ACTORS.P1,
    );
    expect(first).toMatchObject({
      ok: false,
      error: { code: "PULSE_COMMAND_UNCERTAIN", retryable: false },
    });
    expect(second).toMatchObject({
      ok: false,
      error: { code: "PULSE_COMMAND_UNCERTAIN", retryable: false },
    });
    expect(calls).toBe(1);
  });

  it("releases reservation on retryable uncommitted failure and caches deterministic failure", async () => {
    const store = createMemoryIdempotencyStore();
    let attempt = 0;
    const handler = createPulseCommandHandler({
      command: TEST_COUNTER_COMMAND,
      payloadSchema: testCounterIncrementPayloadSchema,
      store,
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

    const transient = await handler(
      VALID_PULSE_FIXTURES.commandR1K1,
      PULSE_TEST_ACTORS.P1,
    );
    expect(transient).toMatchObject({
      ok: false,
      error: { code: "PULSE_REALTIME_UNAVAILABLE", retryable: true },
    });

    const deterministic = await handler(
      VALID_PULSE_FIXTURES.commandRetryR2K1,
      PULSE_TEST_ACTORS.P1,
    );
    expect(deterministic).toMatchObject({
      ok: false,
      replayed: false,
      error: { code: "PULSE_VERSION_CONFLICT" },
    });

    const replayed = await handler(
      { ...VALID_PULSE_FIXTURES.commandR1K1, requestId: "r3" },
      PULSE_TEST_ACTORS.P1,
    );
    expect(replayed).toMatchObject({
      ok: false,
      requestId: "r3",
      replayed: true,
      error: { code: "PULSE_VERSION_CONFLICT" },
    });
    expect(attempt).toBe(2);
  });

  it("fails closed with PULSE_REALTIME_UNAVAILABLE when Redis is down", async () => {
    const brokenStore: PulseIdempotencyStore = {
      reserveOrGet: async () => {
        throw new Error("ECONNREFUSED");
      },
      get: async () => {
        throw new Error("ECONNREFUSED");
      },
      complete: async () => false,
      fail: async () => false,
      markUncertain: async () => false,
      release: async () => false,
    };
    const counter = createTestCounterService({
      store: brokenStore,
      authorize: async () => ({ ok: true }),
    });

    const ack = await counter.handleCommand(
      VALID_PULSE_FIXTURES.commandR1K1,
      PULSE_TEST_ACTORS.P1,
    );
    expect(ack).toMatchObject({
      ok: false,
      requestId: "r1",
      error: { code: "PULSE_REALTIME_UNAVAILABLE", retryable: true },
    });
    expect(counter.getMutationCount()).toBe(0);
  });
});
