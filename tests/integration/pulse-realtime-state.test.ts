import { randomUUID } from "node:crypto";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { io } from "socket.io-client";
import { afterEach, describe, expect, it, vi } from "vitest";

import { createPulseCommandHandler } from "@/lib/pulse/realtime/commandHandler";
import { testCounterIncrementPayloadSchema } from "@/lib/pulse/realtime/testCounter";
import { getRedis } from "@/lib/redis";
import { PULSE_TEST_ACTORS } from "@/lib/pulse/realtime/fixtures";
import {
  createPulseLiveState,
  type PulseChange,
} from "@/lib/pulse/realtime/liveState";
import { hashCommandPayload } from "@/lib/pulse/realtime/protocol";
import type { PulseSourceQuizState } from "@/lib/pulse/realtime/projector";
import { attachPulseSocketServer } from "@/lib/pulse/realtime/socketServer";

const prefix = "pulse:test-live:" + randomUUID();
const deliverEvent = vi.fn();
const requireSnapshot = vi.fn();
const store = createPulseLiveState({
  keyPrefix: prefix,
  deliverEvent,
  requireSnapshot,
});

function op(key: string, quizId = "A") {
  return {
    quizId,
    actor: PULSE_TEST_ACTORS.H,
    requestId: key,
    command: "counter.increment",
    idempotencyKey: key,
    payload: { delta: 1 },
  };
}

function increment(state: PulseSourceQuizState): PulseChange {
  const value = (state.counter ?? 0) + 1;
  return {
    patch: { counter: value },
    event: {
      type: "counter.incremented",
      audience: "base",
      payload: { delta: 1, value },
    },
    result: { value },
  };
}

afterEach(async () => {
  const redis = await getRedis();
  const keys = await redis.keys(prefix + ":*");
  if (keys.length) await redis.del(keys);
});

describe("Pulse 4.3 live state", () => {
  it("orders competing changes, isolates quizzes and reconciles a lost reply", async () => {
    expect(
      await store.initialize("A", { status: "live", counter: 0 }, 10),
    ).toBe(true);
    expect(await store.initialize("A", { status: "lobby" })).toBe(false);
    await store.initialize("B", { status: "live" });
    await Promise.all([
      store.commit(op("one"), increment),
      store.commit(op("two"), increment),
      store.commit(op("one"), increment),
      store.commit(op("one", "B"), increment),
    ]);
    const events = deliverEvent.mock.calls.map(([event]) => event);
    expect(
      events.filter((e) => e.quizId === "A").map((e) => e.version),
    ).toEqual([11, 12]);
    expect(new Set(events.map((e) => e.eventId)).size).toBe(3);
    expect(await store.loadQuizState("A")).toMatchObject({
      version: 12,
      counter: 2,
    });
    expect(await store.loadQuizState("B")).toMatchObject({
      version: 1,
      counter: 1,
    });
    const first = op("one");
    expect(
      await store.reconcile({
        ...first,
        payloadHash: hashCommandPayload(first.command, first.payload),
      }),
    ).toMatchObject({
      found: true,
      outcome: { version: 11, result: { value: 1 } },
    });
    expect(
      await store.commit({ ...first, payload: { delta: 2 } }, increment),
    ).toMatchObject({
      ok: false,
      error: { code: "PULSE_IDEMPOTENCY_CONFLICT" },
    });
  });

  it("rejects stale, cancelled and failed writes without emitting or advancing", async () => {
    await store.initialize("A", { status: "live" });
    expect(
      await store.commit({ ...op("a"), expectedVersion: 4 }, increment),
    ).toMatchObject({ ok: false });
    expect(await store.commit(op("b"), () => null)).toMatchObject({
      ok: false,
    });
    await expect(
      store.commit(op("c"), () => {
        throw new Error("failed");
      }),
    ).rejects.toThrow("failed");
    const redis = await getRedis();
    const scoped = redis.withAbortSignal(AbortSignal.timeout(2000));
    const wrap = vi.spyOn(redis, "withAbortSignal").mockReturnValue(scoped);
    const fail = vi.spyOn(scoped, "eval");
    try {
      await expect(
        store.commit(op("d"), (state) => {
          // State and receipt reads now also use Lua. Fail the actual write.
          fail.mockRejectedValueOnce(new Error("Redis failed"));
          return increment(state);
        }),
      ).rejects.toThrow("Redis failed");
    } finally {
      fail.mockRestore();
      wrap.mockRestore();
    }
    expect(requireSnapshot).toHaveBeenCalledWith("A");
    expect(deliverEvent).not.toHaveBeenCalled();
    expect(await store.loadQuizState("A")).toMatchObject({ version: 0 });
    expect(await store.commit(op("d"), increment)).toMatchObject({
      ok: true,
      version: 1,
    });
  });

  it("routes an authorized command through 4.1 and the default socket loader without duplicate fan-out", async () => {
    const quizId = randomUUID();
    const http = createServer();
    const actor = PULSE_TEST_ACTORS.H;
    const server = attachPulseSocketServer(http, {
      identityResolver: {
        resolveIdentity: async () => ({
          ok: true,
          identity: {
            kind: "user",
            userId: actor.id,
            email: "h@example.org",
            authProvider: "test",
            access: "test",
          },
        }),
      },
      membershipResolver: {
        resolveViewer: async () => ({
          ok: true,
          viewer: { quizId, actor, isPresenter: true },
        }),
      },
      handleCommand: (raw, viewer) => handle(raw, viewer.actor),
    });
    const handle = createPulseCommandHandler({
      command: "counter.increment",
      keyPrefix: prefix + ":cmd",
      payloadSchema: testCounterIncrementPayloadSchema,
      authorize: async () => ({ ok: true }),
      execute: (ctx) => server.liveState.commit(ctx, increment),
      reconcile: server.liveState.reconcile,
    });
    await server.liveState.initialize(quizId, { status: "live", counter: 0 });
    await new Promise<void>((resolve) => http.listen(0, "127.0.0.1", resolve));
    const client = io(
      "http://127.0.0.1:" + (http.address() as AddressInfo).port,
      { path: "/api/pulse/socket", transports: ["websocket"] },
    );
    const events = vi.fn();
    client.on("pulse.event", events);
    try {
      const send = (type: string, message: Record<string, unknown>) =>
        new Promise((resolve) => {
          client.once("pulse.ack", resolve);
          client.emit(type, { type, quizId, ...message });
        });
      expect(await send("pulse.join", { requestId: "join" })).toMatchObject({
        ok: true,
      });
      const command = {
        command: "counter.increment",
        idempotencyKey: "once",
        payload: { delta: 1 },
      };
      expect(
        await send("pulse.command", { ...command, requestId: "first" }),
      ).toMatchObject({ ok: true, version: 1 });
      expect(
        await send("pulse.command", { ...command, requestId: "retry" }),
      ).toMatchObject({ ok: true, version: 1, replayed: true });
      expect(events).toHaveBeenCalledTimes(1);
      expect(await server.liveState.loadQuizState(quizId)).toMatchObject({
        version: 1,
        counter: 1,
      });
    } finally {
      client.disconnect();
      await server.close();
      const redis = await getRedis();
      const keys = await redis.keys("pulse:{" + quizId + "}:*");
      if (keys.length) await redis.del(keys);
    }
  });

  it("flushes a racing join once, tracks filtered versions and recovers gaps", async () => {
    await store.initialize(
      "A",
      { status: "live", counter: 0, internal: { secret: true } },
      10,
    );
    const read = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    const http = createServer();
    const server = attachPulseSocketServer(http, {
      identityResolver: {
        resolveIdentity: async () => ({
          ok: true,
          identity: {
            kind: "participant",
            iitgUserId: "P1",
            email: "p@example.org",
          },
        }),
      },
      membershipResolver: {
        resolveViewer: async ({ quizId }) => ({
          ok: true,
          viewer: { quizId, actor: PULSE_TEST_ACTORS.P1, isPresenter: false },
        }),
      },
      loadQuizState: async (id) => {
        const snapshot = await store.loadQuizState(id);
        read.resolve();
        await release.promise;
        return snapshot;
      },
    });
    const live = createPulseLiveState({
      keyPrefix: prefix,
      deliverEvent: server.deliverEvent,
      requireSnapshot,
    });
    await new Promise<void>((resolve) => http.listen(0, "127.0.0.1", resolve));
    const client = io(
      "http://127.0.0.1:" + (http.address() as AddressInfo).port,
      { path: "/api/pulse/socket", transports: ["websocket"] },
    );
    const messages: Record<string, unknown>[] = [];
    client.on("pulse.snapshot", (m) => messages.push(m));
    client.on("pulse.event", (m) => messages.push(m));
    try {
      client.emit("pulse.join", {
        type: "pulse.join",
        quizId: "A",
        requestId: "join",
      });
      await read.promise;
      await store.initialize("B", { status: "live", counter: 0 });
      await Promise.all([
        live.commit(op("a"), increment),
        live.commit(op("private"), () => ({
          patch: { internal: { note: "private" } },
          event: {
            type: "host.note",
            audience: "hosts",
            payload: { note: "private" },
          },
        })),
        live.commit(op("b"), increment),
      ]);
      expect(await store.loadQuizState("B")).toMatchObject({
        version: 0,
        counter: 0,
      });
      release.resolve();
      await vi.waitFor(() =>
        expect(messages.map((m) => m.version)).toEqual([10, 11, 13]),
      );
      expect(messages[2]).toMatchObject({
        prevVisibleVersion: 11,
        payload: { value: 2 },
      });
      expect(JSON.stringify(messages)).not.toMatch(/secret|private/);
      const gap = new Promise((resolve) =>
        client.once("snapshot.required", resolve),
      );
      server.deliverEvent({
        quizId: "A",
        version: 15,
        type: "quiz.state.changed",
        eventId: "gap",
        audience: "base",
        serverTime: new Date().toISOString(),
        payload: { status: "live" },
      });
      expect(await gap).toMatchObject({ reason: "gap_detected" });
      client.emit("pulse.snapshot.request", {
        type: "pulse.snapshot.request",
        quizId: "A",
        requestId: "retry",
      });
      await vi.waitFor(() =>
        expect(messages[3]).toMatchObject({
          type: "pulse.snapshot",
          version: 13,
          state: { counter: 2 },
        }),
      );
    } finally {
      release.resolve();
      client.disconnect();
      await server.close();
    }
  });
});
