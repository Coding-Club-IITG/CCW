import { fork } from "node:child_process";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { fileURLToPath } from "node:url";
import mongoose from "mongoose";
import { io, type Socket } from "socket.io-client";
import {
  afterAll,
  afterEach,
  beforeAll,
  describe,
  expect,
  it,
  vi,
} from "vitest";

import { recordAudit } from "@/lib/pulse/audit";
import { defaultPulseConfig } from "@/lib/pulse/deckSchemas";
import {
  createPulseLiveState,
  type PulseDurableIntent,
  type PulseDurableStore,
} from "@/lib/pulse/realtime/liveState";
import type { PulseViewer } from "@/lib/pulse/realtime/permissions";
import { removeLiveCoHost } from "@/lib/pulse/realtime/presenterBackend";
import { createPresenterCheckpoint } from "@/lib/pulse/realtime/presenterCheckpoint";
import { createPresenterService } from "@/lib/pulse/realtime/presenterService";
import { projectEvent, projectSnapshot } from "@/lib/pulse/realtime/projector";
import {
  hashCommandPayload,
  makePulseRealtimeError,
  type PulseAck,
  type PulseSnapshot,
} from "@/lib/pulse/realtime/protocol";
import { attachPulseSocketServer } from "@/lib/pulse/realtime/socketServer";
import { getRedis } from "@/lib/redis";
import PulseAuditEvent from "@/models/PulseAuditEvent";
import PulseQuiz from "@/models/PulseQuiz";
import {
  clearTestMongo,
  startTestMongo,
  stopTestMongo,
} from "../utils/mongodb";

const deck = {
  ...defaultPulseConfig(),
  slides: [
    {
      slideId: "intro",
      order: 0,
      type: "info",
      content: { markdown: "Welcome" },
    },
    {
      slideId: "question",
      order: 1,
      type: "mcq",
      content: {
        text: "Which one?",
        options: ["One", "Two"],
        correctOptions: [0],
      },
    },
  ],
};
const prefix = `pulse:test-presenter:${randomUUID()}`;
let currentTime = Date.now();
const now = () => currentTime;
const deliverEvent = vi.fn();
const requireSnapshot = vi.fn();

beforeAll(async () => {
  await startTestMongo();
  await Promise.all([PulseQuiz.init(), PulseAuditEvent.init()]);
  const redis = await getRedis();
  await redis.ping();
}, 20_000);

afterEach(async () => {
  if (mongoose.connection.readyState === 1) await clearTestMongo();
  const redis = await getRedis();
  const keys = await redis.keys(prefix + ":*");
  if (keys.length) await redis.del(keys);
});
afterAll(async () => {
  if (mongoose.connection.readyState === 1) await stopTestMongo();
});

function harness(
  durable = createPresenterCheckpoint(),
  options: { withResults?: boolean; leaderboardEnabled?: boolean } = {},
) {
  const liveState = createPulseLiveState({
    keyPrefix: prefix,
    now,
    durable,
    deliverEvent,
    requireSnapshot,
  });
  const timers = { plan: vi.fn(() => ({ generation: randomUUID() })) };
  const results = {
    read: vi.fn(async () => ({
      optionCounts: { "0": 1 },
      rankings: [{ rank: 1, displayName: "Player", score: 100 }],
    })),
  };
  const service = createPresenterService({
    liveState,
    now,
    keyPrefix: prefix,
    loadDeck: async () => ({
      ...deck,
      status: "lobby_open",
      settings:
        options.leaderboardEnabled === false
          ? {
              ...deck.settings,
              leaderboard: {
                enabled: false,
                showManually: false,
                showAtEnd: false,
                showAfterQuestions: [],
              },
            }
          : deck.settings,
    }),
    reauthorize: async (viewer) =>
      !!(await PulseQuiz.exists({
        _id: viewer.quizId,
        $or: [{ ownerId: viewer.actor.id }, { coHostIds: viewer.actor.id }],
      })),
    timers,
    results: options.withResults === false ? undefined : results,
  });
  return { liveState, service, timers, results };
}

async function fixture(liveState: ReturnType<typeof createPulseLiveState>) {
  currentTime = Date.now();
  const ownerId = new mongoose.Types.ObjectId();
  const coHostId = new mongoose.Types.ObjectId();
  const quiz = await PulseQuiz.create({
    ...deck,
    ownerId,
    coHostIds: [coHostId],
    roomCode: "A7K9P2",
    status: "lobby_open",
    hostAssignments: [
      {
        email: "cohost@example.com",
        userId: coHostId,
        role: "cohost",
        assignedBy: ownerId,
      },
    ],
  });
  const quizId = quiz.id as string;
  const response = {
    participantId: "player",
    actorId: "player",
    displayName: "Player",
    email: "private@example.com",
    registrationResponses: {},
    blocked: false,
    removed: false,
    selectedOptions: [0],
  };
  await liveState.initialize(
    quizId,
    { status: "lobby_open", activePresenterId: null, participants: [response] },
    14,
  );
  const a: PulseViewer = {
    quizId,
    actor: { kind: "host", role: "owner", id: ownerId.toString() },
    isPresenter: false,
  };
  const b: PulseViewer = {
    quizId,
    actor: { kind: "host", role: "cohost", id: coHostId.toString() },
    isPresenter: false,
  };
  return { quizId, a, b, response };
}

function packet(
  viewer: PulseViewer,
  command: string,
  connectionId: string,
  options: {
    key?: string;
    version?: number;
    ownershipId?: string;
    data?: Record<string, unknown>;
  } = {},
) {
  return {
    type: "pulse.command",
    quizId: viewer.quizId,
    command,
    requestId: randomUUID(),
    idempotencyKey: options.key ?? randomUUID(),
    expectedVersion: options.version,
    payload: {
      connectionId,
      ...(options.ownershipId ? { ownershipId: options.ownershipId } : {}),
      ...options.data,
    },
  };
}

async function crashClaim(
  viewer: PulseViewer,
  connectionId: string,
  phase: "reserved" | "committed",
) {
  const original = packet(viewer, "presenter.claim", connectionId);
  const child = fork(
    fileURLToPath(
      new URL("../fixtures/pulse-presenter-crash.ts", import.meta.url),
    ),
    {
      execArgv: ["--import", "tsx"],
      stdio: ["ignore", "ignore", "inherit", "ipc"],
    },
  );
  const exit = once(child, "exit");
  try {
    const message = once(child, "message", {
      signal: AbortSignal.timeout(12_000),
    });
    child.send({
      viewer,
      prefix,
      packet: original,
      connectionId,
      now: now(),
      phase,
    });
    expect((await message)[0]).toHaveProperty(phase);
    return original;
  } finally {
    child.kill();
    await exit;
  }
}

describe("Pulse presenter ownership and lifecycle", () => {
  it("races two independent live-state writers for one Redis claim", async () => {
    const checkpoint = createPresenterCheckpoint();
    let arrivals = 0;
    let release!: () => void;
    const sameBase = new Promise<void>((resolve) => {
      release = resolve;
    });
    const durable = {
      ...checkpoint,
      async revision(quizId: string) {
        const revision = await checkpoint.revision(quizId);
        if (++arrivals === 2) release();
        await sameBase;
        return revision;
      },
    };
    const one = harness(durable),
      two = harness(durable);
    const { a, b, quizId } = await fixture(one.liveState);
    const [ac, bc] = [randomUUID(), randomUUID()];
    await Promise.all([one.service.join(a, ac), two.service.join(b, bc)]);
    const replies = await Promise.all([
      one.service.handle(packet(a, "presenter.claim", ac), a, ac),
      two.service.handle(packet(b, "presenter.claim", bc), b, bc),
    ]);
    expect(replies.filter((reply) => reply.ok)).toHaveLength(1);
    expect(arrivals).toBe(2);
    const winner = replies[0].ok ? a : b;
    expect(replies.find((reply) => !reply.ok)).toMatchObject({
      error: {
        code: "PULSE_PRESENTER_OCCUPIED",
        currentPresenterId: winner.actor.id,
      },
    });
    expect(await one.liveState.loadQuizState(quizId)).toMatchObject({
      version: 15,
      activePresenterId: winner.actor.id,
    });
    expect(
      await PulseAuditEvent.countDocuments({
        quizId,
        type: "presenter.claimed",
      }),
    ).toBe(1);
    expect(deliverEvent).toHaveBeenCalledTimes(1);
  });

  it("recovers a crash before B's distinct claim, then fences a late finalizer and old cleanup", async () => {
    const one = harness();
    const { a, b, quizId } = await fixture(one.liveState);
    let ac = randomUUID();
    let bc = randomUUID();
    await Promise.all([one.service.join(a, ac), one.service.join(b, bc)]);
    const original = await crashClaim(a, ac, "committed");
    const redis = await getRedis();
    const root = `${prefix}:{${quizId}}`;
    expect(await redis.hGet(root + ":state", "version")).toBe("14");
    expect(await redis.get(root + ":presenter")).toBeNull();
    const durable = await PulseQuiz.findById(quizId).lean();
    expect(durable?.checkpoint).toMatchObject({
      liveVersion: 15,
      liveDecision: "committed",
    });
    expect(durable?.presenter?.activePresenterId?.toString()).toBe(a.actor.id);
    expect(
      await PulseAuditEvent.countDocuments({
        quizId,
        type: "presenter.claimed",
      }),
    ).toBe(1);
    expect(deliverEvent).not.toHaveBeenCalled();
    const readOnly = createPulseLiveState({
      keyPrefix: prefix,
      now,
      deliverEvent,
      requireSnapshot,
    });
    await expect(readOnly.loadQuizState(quizId)).rejects.toThrow(
      "Pulse transition is pending",
    );

    const checkpoint = createPresenterCheckpoint();
    let release!: () => void;
    let reached!: () => void;
    const paused = new Promise<void>((resolve) => {
      release = resolve;
    });
    const observing = new Promise<void>((resolve) => {
      reached = resolve;
    });
    const stale = harness({
      ...checkpoint,
      async resolve(intent, allowAbort) {
        const decision = await checkpoint.resolve(intent, allowAbort);
        reached();
        await paused;
        return decision;
      },
    });
    const delayedFinalizer = stale.liveState.loadQuizState(quizId);
    try {
      await observing;
      const fresh = harness();
      const attempted = packet(b, "presenter.claim", bc);
      expect(await fresh.service.handle(attempted, b, bc)).toMatchObject({
        ok: false,
        error: {
          code: "PULSE_PRESENTER_OCCUPIED",
          currentPresenterId: a.actor.id,
        },
      });
      const aCommitted = await fresh.liveState.loadQuizState(quizId);
      expect(aCommitted).toMatchObject({
        version: 15,
        activePresenterId: a.actor.id,
      });
      expect(
        await fresh.liveState.reconcile({
          ...original,
          actor: a.actor,
          payloadHash: hashCommandPayload(original.command, original.payload),
        }),
      ).toMatchObject({ found: true, outcome: { version: 15 } });
      expect(
        await fresh.liveState.reconcile({
          ...attempted,
          actor: b.actor,
          payloadHash: hashCommandPayload(attempted.command, attempted.payload),
        }),
      ).toEqual({ found: false });
      const aEpoch = aCommitted!.presenterLease!.ownershipId;

      currentTime += 31_000;
      bc = randomUUID();
      await fresh.service.join(b, bc);
      expect(
        await fresh.service.handle(packet(b, "presenter.claim", bc), b, bc),
      ).toMatchObject({ ok: true, version: 17 });
      const finalLock = await redis.get(root + ":presenter");
      await fresh.service.leave(a, ac, aEpoch);
      ac = randomUUID();
      await fresh.service.join(a, ac);
      expect(await fresh.service.handle(original, a, ac)).toMatchObject({
        ok: false,
      });
      release();
      expect(await delayedFinalizer).toMatchObject({
        activePresenterId: b.actor.id,
        version: 17,
      });
      expect(await redis.get(root + ":presenter")).toBe(finalLock);
      expect(
        await PulseAuditEvent.countDocuments({
          quizId,
          type: "presenter.claimed",
          "actor.userId": a.actor.id,
        }),
      ).toBe(1);
      expect(deliverEvent.mock.calls.map(([event]) => event.version)).toEqual([
        15, 16, 17,
      ]);
    } finally {
      release();
      await delayedFinalizer.catch(() => {});
    }
  }, 25_000);

  it.each([25_001, 31_000])(
    "recovers A's committed claim after presence expires, %i ms after the crash",
    async (elapsed) => {
      const { liveState, service } = harness();
      const { quizId, a, b } = await fixture(liveState);
      const ac = randomUUID();
      let bc = randomUUID();
      await service.join(a, ac);
      currentTime += 5_000;
      await service.join(b, bc);
      const original = await crashClaim(a, ac, "committed");
      const redis = await getRedis();
      const root = `${prefix}:{${quizId}}`;
      const intent: PulseDurableIntent = JSON.parse(
        (await redis.hGet(root + ":state", "pending"))!,
      );
      currentTime += elapsed;
      expect(intent.lease!.expiresAt > now()).toBe(elapsed < 30_000);
      expect(
        await redis.zCount(
          root + ":presence:" + a.actor.id,
          `(${now()}`,
          "+inf",
        ),
      ).toBe(0);
      const fresh = harness();
      // When both original connections have expired, B's new join is the first recovery read.
      if (elapsed >= 30_000) {
        bc = randomUUID();
        await fresh.service.join(b, bc);
      }
      const claim = packet(b, "presenter.claim", bc);
      expect(claim.idempotencyKey).not.toBe(original.idempotencyKey);
      expect(await fresh.service.handle(claim, b, bc)).toMatchObject({
        ok: true,
        version: 17,
      });
      const finalLock = await redis.get(root + ":presenter");
      await fresh.service.leave(a, ac, intent.lease!.ownershipId);
      expect(await redis.get(root + ":presenter")).toBe(finalLock);
      expect(await fresh.liveState.loadQuizState(quizId)).toMatchObject({
        version: 17,
        activePresenterId: b.actor.id,
        presenterLease: { hostId: b.actor.id },
      });
      expect(
        (await PulseQuiz.findById(quizId).lean())?.checkpoint,
      ).toMatchObject({ liveVersion: 17 });
      expect(
        await PulseAuditEvent.countDocuments({
          quizId,
          "actor.userId": a.actor.id,
          type: "presenter.claimed",
        }),
      ).toBe(1);
      expect(deliverEvent.mock.calls.map(([event]) => event.version)).toEqual([
        15, 16, 17,
      ]);
    },
    25_000,
  );

  it("aborts a dead worker's undecided reservation after its deadline and fences a late Mongo write", async () => {
    const { liveState, service } = harness();
    const { quizId, a, b } = await fixture(liveState);
    const ac = randomUUID(),
      bc = randomUUID();
    await Promise.all([service.join(a, ac), service.join(b, bc)]);
    await crashClaim(a, ac, "reserved");
    const redis = await getRedis();
    const root = `${prefix}:{${quizId}}`;
    const intent: PulseDurableIntent = JSON.parse(
      (await redis.hGet(root + ":state", "pending"))!,
    );
    const checkpoint = createPresenterCheckpoint();
    const fresh = harness({
      ...checkpoint,
      async commit(next) {
        expect(
          (await PulseQuiz.findById(quizId).lean())?.checkpoint,
        ).toMatchObject({
          liveDecision: "aborted",
          liveDecisionId: intent.id,
          liveVersion: null,
        });
        await checkpoint.commit(next);
      },
    });
    const claim = packet(b, "presenter.claim", bc);
    currentTime = intent.deadline - 1;
    expect(await fresh.service.handle(claim, b, bc)).toMatchObject({
      ok: false,
      error: { code: "PULSE_COMMAND_IN_PROGRESS" },
    });
    expect(await redis.hGet(root + ":state", "version")).toBe("14");
    expect(await PulseAuditEvent.countDocuments({ quizId })).toBe(0);
    currentTime = intent.deadline;
    expect(
      await fresh.service.handle({ ...claim, requestId: randomUUID() }, b, bc),
    ).toMatchObject({ ok: true, version: 15 });
    const finalLock = await redis.get(root + ":presenter");
    await expect(checkpoint.commit(intent)).rejects.toMatchObject({
      error: { code: "PULSE_VERSION_CONFLICT" },
    });
    await fresh.service.leave(a, ac, intent.lease!.ownershipId);
    expect(await redis.get(root + ":presenter")).toBe(finalLock);
    expect(await redis.get(intent.receiptKey)).toBeNull();
    expect(await fresh.liveState.loadQuizState(quizId)).toMatchObject({
      version: 15,
      activePresenterId: b.actor.id,
    });
    expect(await PulseAuditEvent.countDocuments({ quizId })).toBe(1);
    expect(deliverEvent.mock.calls.map(([event]) => event.version)).toEqual([
      15,
    ]);
  }, 25_000);

  it("handles handoff, last-tab cleanup, reconnect, and delayed cleanup after reclaim", async () => {
    const { liveState, service } = harness();
    const { quizId, a, b } = await fixture(liveState);
    const [a1, a2, b1, a3] = Array.from({ length: 4 }, () => randomUUID());
    await Promise.all([
      service.join(a, a1),
      service.join(a, a2),
      service.join(b, b1),
    ]);
    const send = (
      viewer: PulseViewer,
      connection: string,
      command: string,
      input?: Parameters<typeof packet>[3],
    ) =>
      service.handle(
        packet(viewer, command, connection, input),
        viewer,
        connection,
      );
    expect(await send(a, a1, "presenter.claim")).toMatchObject({
      ok: true,
      version: 15,
    });
    const first = (await liveState.loadQuizState(quizId))!.presenterLease!;
    await service.leave(a, a1, first.ownershipId);
    expect(await liveState.loadQuizState(quizId)).toMatchObject({
      version: 15,
      activePresenterId: a.actor.id,
    });
    expect(
      await send(a, a2, "quiz.start", {
        version: 15,
        ownershipId: first.ownershipId,
      }),
    ).toMatchObject({ ok: true, version: 16 });
    expect(
      await send(b, b1, "presenter.navigate", {
        version: 16,
        ownershipId: first.ownershipId,
        data: { slideId: "question" },
      }),
    ).toMatchObject({ ok: false });
    await service.leave(a, a2, first.ownershipId);
    expect(await liveState.loadQuizState(quizId)).toMatchObject({
      version: 17,
      activePresenterId: null,
      activeSlideId: "intro",
    });
    expect(await send(b, b1, "presenter.claim")).toMatchObject({
      ok: true,
      version: 18,
    });
    const second = (await liveState.loadQuizState(quizId))!.presenterLease!;
    expect(
      await send(b, b1, "presenter.navigate", {
        version: 18,
        ownershipId: second.ownershipId,
        data: { slideId: "question" },
      }),
    ).toMatchObject({ ok: true, version: 19 });
    await service.join(a, a3);
    expect(
      await service.handle(
        packet(a, "presenter.release", a2, {
          version: 16,
          ownershipId: first.ownershipId,
        }),
        a,
        a3,
      ),
    ).toMatchObject({ ok: false });
    expect(
      await send(b, b1, "presenter.handoff", {
        version: 19,
        ownershipId: second.ownershipId,
        data: { targetHostId: a.actor.id },
      }),
    ).toMatchObject({ ok: true, version: 20 });
    for (const command of ["presenter.release", "presenter.renew"]) {
      expect(
        await send(a, a3, command, {
          version: 20,
          ownershipId: first.ownershipId,
        }),
      ).toMatchObject({ ok: false });
    }
    // Simulate the new connection dropping before its own cleanup callback.
    await liveState.setPresence({
      quizId,
      actorId: a.actor.id,
      connectionId: a3,
    });
    await service.leave(a, a2, first.ownershipId);
    expect(await liveState.loadQuizState(quizId)).toMatchObject({
      version: 20,
      activePresenterId: a.actor.id,
      activeSlideId: "question",
    });
  });

  it("fences role revocation between authorization and persistence and rejects cross-quiz commands", async () => {
    const checkpoint = createPresenterCheckpoint();
    const durable: PulseDurableStore = {
      ...checkpoint,
      async commit(intent) {
        await PulseQuiz.updateOne(
          { _id: intent.event.quizId },
          { $pull: { coHostIds: intent.actor.id } },
        );
        return checkpoint.commit(intent);
      },
    };
    const { liveState, service } = harness(durable);
    const { a, b, quizId } = await fixture(liveState);
    const connection = randomUUID();
    await service.join(b, connection);
    expect(
      await service.handle(
        packet(
          { ...b, quizId: new mongoose.Types.ObjectId().toString() },
          "presenter.claim",
          connection,
        ),
        b,
        connection,
      ),
    ).toMatchObject({ ok: false });
    const payload = packet(b, "presenter.claim", connection);
    expect(await service.handle(payload, b, connection)).toMatchObject({
      ok: false,
      error: { code: "PULSE_NOT_HOST" },
    });
    expect(
      await service.handle(
        { ...payload, requestId: randomUUID() },
        b,
        connection,
      ),
    ).toMatchObject({ ok: false });
    expect(await liveState.loadQuizState(quizId)).toMatchObject({
      version: 14,
      activePresenterId: null,
    });
    expect(await PulseAuditEvent.countDocuments({ quizId })).toBe(0);
    expect(a.actor.id).not.toBe(b.actor.id);
  });

  it("dispatches presenter commands on joined sockets and revokes all removed host tabs", async () => {
    const checkpoint = createPresenterCheckpoint();
    const { liveState } = harness(checkpoint);
    const { a, b, quizId } = await fixture(liveState);
    const http = createServer();
    const server = attachPulseSocketServer(http, {
      now,
      presenter: {
        keyPrefix: prefix,
        durable: checkpoint,
        loadDeck: async () => ({ ...deck, status: "lobby_open" }),
        reauthorize: async (viewer) =>
          !!(await PulseQuiz.exists({
            _id: quizId,
            $or: [{ ownerId: viewer.actor.id }, { coHostIds: viewer.actor.id }],
          })),
      },
      identityResolver: {
        async resolveIdentity({ auth }) {
          return {
            ok: true,
            identity: {
              kind: "user",
              userId: String(auth.id),
              email: "host@example.com",
              authProvider: "microsoft",
              access: "member",
            },
          };
        },
      },
      membershipResolver: {
        async resolveViewer({ quizId: requested, identity }) {
          const member =
            identity.kind === "user" &&
            [a, b].find(({ actor }) => actor.id === identity.userId);
          const allowed =
            member &&
            requested === quizId &&
            (await PulseQuiz.exists({
              _id: quizId,
              $or: [
                { ownerId: member.actor.id },
                { coHostIds: member.actor.id },
              ],
            }));
          return member && allowed
            ? { ok: true, viewer: member }
            : {
                ok: false,
                error: makePulseRealtimeError(
                  "PULSE_NOT_AUTHORIZED",
                  "No quiz access.",
                ),
              };
        },
      },
    });
    await new Promise<void>((resolve) => http.listen(0, "127.0.0.1", resolve));
    const clients: Socket[] = [];
    const event = <T>(socket: Socket, name: string) =>
      new Promise<T>((resolve, reject) => {
        const timer = setTimeout(
          () => reject(new Error(`Missing ${name}`)),
          3_000,
        );
        socket.once(name, (payload: T) => {
          clearTimeout(timer);
          resolve(payload);
        });
      });
    async function join(viewer: PulseViewer) {
      const client = io(
        `http://127.0.0.1:${(http.address() as AddressInfo).port}`,
        {
          path: "/api/pulse/socket",
          transports: ["websocket"],
          auth: { id: viewer.actor.id },
          autoConnect: false,
        },
      );
      clients.push(client);
      const connected = event(client, "connect");
      client.connect();
      await connected;
      const snapshot = event<PulseSnapshot>(client, "pulse.snapshot");
      const ack = event<PulseAck>(client, "pulse.ack");
      client.emit("pulse.join", {
        type: "pulse.join",
        quizId,
        requestId: randomUUID(),
      });
      const state = (await snapshot).state;
      expect(await ack).toMatchObject({ ok: true });
      return { client, connection: String(state?.connectionId) };
    }
    try {
      const owner = await join(a);
      const claimant = await join(b);
      const otherTab = await join(b);
      const ownSnapshot = event<PulseSnapshot>(
        claimant.client,
        "pulse.snapshot",
      );
      const hostSnapshot = event<PulseSnapshot>(owner.client, "pulse.snapshot");
      const ack = event<PulseAck>(claimant.client, "pulse.ack");
      claimant.client.emit(
        "pulse.command",
        packet(b, "presenter.claim", claimant.connection),
      );
      expect(await ack).toMatchObject({ ok: true, version: 15 });
      expect((await ownSnapshot).state).toMatchObject({
        activePresenterId: b.actor.id,
        ownershipId: expect.any(String),
      });
      expect((await hostSnapshot).state).not.toHaveProperty("ownershipId");
      const revoked = [claimant, otherTab].map(({ client }) =>
        event(client, "pulse.access.ended"),
      );
      const quiz = (await PulseQuiz.findById(quizId).lean())!;
      expect(
        await removeLiveCoHost(
          {
            quiz,
            actor: a.actor,
            target: { id: b.actor.id, email: "cohost@example.com" },
          },
          server.liveState,
        ),
      ).toMatchObject({ ok: true, version: 16 });
      await Promise.all(revoked);
      expect(await liveState.loadQuizState(quizId)).toMatchObject({
        version: 16,
        activePresenterId: null,
      });
      expect((await PulseQuiz.findById(quizId).lean())?.coHostIds).toEqual([]);
    } finally {
      clients.forEach((client) => client.disconnect());
      await server.close();
    }
  });

  it.each([true, false])(
    "gates aggregate reveals independently of rankings, with provider available=%s",
    async (withResults) => {
      const { liveState, service } = harness(createPresenterCheckpoint(), {
        withResults,
        leaderboardEnabled: false,
      });
      const { quizId, a, b } = await fixture(liveState);
      const connection = randomUUID();
      await service.join(a, connection);
      await service.handle(
        packet(a, "presenter.claim", connection),
        a,
        connection,
      );
      const ownershipId = (await liveState.loadQuizState(quizId))!
        .presenterLease!.ownershipId;
      const send = (
        command: string,
        version: number,
        data?: Record<string, unknown>,
      ) =>
        service.handle(
          packet(a, command, connection, { version, ownershipId, data }),
          a,
          connection,
        );
      await send("quiz.start", 15);
      await send("presenter.navigate", 16, { slideId: "question" });
      await send("quiz.close_responses", 17, { scope: "slide" });
      expect(await send("quiz.reveal", 18, { kind: "ranking" })).toMatchObject({
        ok: false,
      });
      const result = await send("quiz.reveal", 18, { kind: "results" });
      const state = (await liveState.loadQuizState(quizId))!;
      if (!withResults) {
        expect(result).toMatchObject({
          ok: false,
          error: { code: "PULSE_REALTIME_UNAVAILABLE" },
        });
        expect(state.version).toBe(18);
        expect(state.presenterLifecycle?.revealed).toBeUndefined();
        expect(deliverEvent).toHaveBeenCalledTimes(4);
        return;
      }
      expect(result).toMatchObject({ ok: true, version: 19 });
      const participant: PulseViewer = {
        ...b,
        actor: { kind: "participant", role: "participant", id: "player" },
      };
      const expected = { optionCounts: { "0": 1 } };
      expect(state.presenterResults).toEqual(expected);
      expect(projectSnapshot(participant, state).state?.results).toEqual(
        expected,
      );
      expect(
        projectEvent(participant, deliverEvent.mock.calls.at(-1)![0])?.payload
          .results,
      ).toEqual(expected);
    },
  );

  it("rolls a failed audit back, retries the same action, and completes with timer and result doubles", async () => {
    const checkpoint = createPresenterCheckpoint({
      audit: vi
        .fn(recordAudit)
        .mockRejectedValueOnce(new Error("audit unavailable")),
    });
    const { liveState, service, timers, results } = harness(checkpoint);
    const { a, b, quizId, response } = await fixture(liveState);
    const connection = randomUUID();
    await service.join(a, connection);
    const claim = packet(a, "presenter.claim", connection);
    expect(await service.handle(claim, a, connection)).toMatchObject({
      ok: false,
    });
    expect(await liveState.loadQuizState(quizId)).toMatchObject({
      version: 14,
      activePresenterId: null,
    });
    expect(
      (await PulseQuiz.findById(quizId).lean())?.checkpoint?.liveVersion,
    ).toBeNull();
    expect(await PulseAuditEvent.countDocuments({ quizId })).toBe(0);
    expect(
      await service.handle(
        { ...claim, requestId: randomUUID() },
        a,
        connection,
      ),
    ).toMatchObject({ ok: true, version: 15 });
    const ownershipId = (await liveState.loadQuizState(quizId))!.presenterLease!
      .ownershipId;
    const send = (
      command: string,
      version: number,
      data?: Record<string, unknown>,
    ) =>
      service.handle(
        packet(a, command, connection, { version, ownershipId, data }),
        a,
        connection,
      );
    expect(await send("quiz.start", 15)).toMatchObject({
      ok: true,
      version: 16,
    });
    expect(
      await send("presenter.navigate", 15, { slideId: "question" }),
    ).toMatchObject({ ok: false });
    expect(
      await send("presenter.navigate", 16, { slideId: "missing" }),
    ).toMatchObject({ ok: false });
    expect(
      await send("presenter.navigate", 16, { slideId: "question" }),
    ).toMatchObject({ ok: true, version: 17 });
    expect(await send("quiz.reveal_answer", 17)).toMatchObject({ ok: false });
    expect(
      await send("quiz.close_responses", 17, { scope: "slide" }),
    ).toMatchObject({ ok: true, version: 18 });
    expect(await send("quiz.reveal", 18, { kind: "ranking" })).toMatchObject({
      ok: true,
      version: 19,
    });
    expect(
      await send("quiz.close_responses", 19, { scope: "quiz" }),
    ).toMatchObject({ ok: true, version: 20 });
    expect(await send("quiz.end", 20)).toMatchObject({ ok: true, version: 21 });
    expect(await send("quiz.start", 21)).toMatchObject({ ok: false });
    const state = (await liveState.loadQuizState(quizId))!;
    expect(state).toMatchObject({
      version: 21,
      status: "completed",
      activePresenterId: null,
      participants: [response],
    });
    const participant: PulseViewer = {
      ...b,
      actor: { kind: "participant", role: "participant", id: "player" },
    };
    expect(projectSnapshot(participant, state).state).not.toHaveProperty(
      "activePresenterId",
    );
    expect(
      projectSnapshot(participant, state).state?.question,
    ).not.toHaveProperty("correctOptions");
    expect(timers.plan).toHaveBeenCalledWith(
      expect.objectContaining({ action: { type: "complete" } }),
    );
    expect(results.read).toHaveBeenCalledWith(
      expect.objectContaining({ version: 20, kind: "ranking" }),
    );
    expect(await PulseAuditEvent.countDocuments({ quizId })).toBe(7);
  });

  it("finishes a committed decision after a required Redis write fails and the caller retries", async () => {
    const checkpoint = createPresenterCheckpoint();
    const redis = await getRedis();
    const { liveState, service } = harness({
      ...checkpoint,
      async commit(intent) {
        await checkpoint.commit(intent);
        await redis.hSet(
          `${prefix}:{${intent.event.quizId}}:presenter`,
          "fault",
          "wrong Redis type",
        );
      },
    });
    const { a, quizId } = await fixture(liveState);
    const connection = randomUUID();
    await service.join(a, connection);
    const claim = packet(a, "presenter.claim", connection);
    expect(await service.handle(claim, a, connection)).toMatchObject({
      ok: false,
      error: { code: "PULSE_COMMAND_UNCERTAIN" },
    });
    expect(await redis.hGet(`${prefix}:{${quizId}}:state`, "version")).toBe(
      "14",
    );
    expect(await PulseAuditEvent.countDocuments({ quizId })).toBe(1);
    expect(deliverEvent).not.toHaveBeenCalled();
    await redis.del(`${prefix}:{${quizId}}:presenter`);
    expect(
      await service.handle(
        { ...claim, requestId: randomUUID() },
        a,
        connection,
      ),
    ).toMatchObject({
      ok: true,
      replayed: true,
      version: 15,
    });
    expect(await PulseAuditEvent.countDocuments({ quizId })).toBe(1);
    expect(deliverEvent).toHaveBeenCalledTimes(1);
  });
});
