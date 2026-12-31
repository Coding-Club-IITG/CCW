import { createPhase5Runtime } from "./phase5Runtime";
import { randomUUID } from "node:crypto";
import { createPulseLiveState, type PulseDurableStore } from "./liveState";
import { createPresenterCheckpoint } from "./presenterCheckpoint";
import {
  loadPresenterDeck,
  reauthorizePresenter,
  setPresenterBackendLiveState,
} from "./presenterBackend";
import {
  createPresenterService,
  isPresenterCommand,
  isPresenterHost,
} from "./presenterService";
import type { Server as HttpServer } from "node:http";
import { Server as SocketIOServer, type Socket } from "socket.io";

import type {
  PulseMembershipResolver,
  PulseSocketIdentity,
  PulseSocketIdentityResolver,
} from "@/lib/pulse/realtime/auth";
import {
  canViewerPerformCommand,
  deriveRoomsForViewer,
  pulseQuizRoom,
  viewerIdentityKey,
  type PulseViewer,
} from "@/lib/pulse/realtime/permissions";
import {
  projectEvent,
  projectSnapshot,
  type PulseSourceEvent,
  type PulseSourceQuizState,
} from "@/lib/pulse/realtime/projector";
import {
  makePulseRealtimeError,
  parsePulseMessage,
  pulseCommandMessageSchema,
  pulseJoinMessageSchema,
  pulseSnapshotRequestSchema,
  type PulseAck,
  type PulseSnapshotRequired,
  type PulseSnapshotRequiredReason,
  type PulseVerifiedActor,
} from "@/lib/pulse/realtime/protocol";
import { PULSE_ACCESS_ENDED_MESSAGE } from "@/lib/pulse/roomLookup";

/* ---------- Phase 4.4 connection lifecycle hooks ---------- */

export type PulseConnectionLifecycleHooks = {
  onConnect?: (event: {
    socketId: string;
    identity: PulseSocketIdentity;
    connectedAt: string;
  }) => void | Promise<void>;
  onJoin?: (event: {
    socketId: string;
    quizId: string;
    viewer: PulseViewer;
    joinedAt: string;
  }) => void | Promise<void>;
  onLeave?: (event: {
    socketId: string;
    quizId: string;
    viewer: PulseViewer;
    leftAt: string;
  }) => void | Promise<void>;
  onDisconnect?: (event: {
    socketId: string;
    identity: PulseSocketIdentity;
    quizId: string | null;
    viewer: PulseViewer | null;
    reason: string;
    disconnectedAt: string;
  }) => void | Promise<void>;
  onAccessRevoked?: (event: {
    socketId: string;
    quizId: string;
    viewer: PulseViewer;
    reason: "removed_or_blocked" | "revoked";
    revokedAt: string;
  }) => void | Promise<void>;
};

export type PulseSocketData = {
  identity: PulseSocketIdentity;
  quizId: string | null;
  viewer: PulseViewer | null;
  joinedRooms: string[];
  control?: { id: string; ownershipId?: string };
};

export type PulseSocketServerOptions = {
  identityResolver: PulseSocketIdentityResolver;
  membershipResolver: PulseMembershipResolver;
  loadQuizState?: (quizId: string) => Promise<PulseSourceQuizState | null>;
  /**
   * `context.receivedAt` is when this server received the message, taken before
   * membership checks or queueing. Answer deadlines are judged against it.
   */
  handleCommand?: (
    rawMessage: unknown,
    viewer: PulseViewer,
    context: { receivedAt: number },
  ) => Promise<PulseAck>;
  hooks?: PulseConnectionLifecycleHooks;
  path?: string;
  corsOrigins?: string[];
  now?: () => number;
  presenter?: Omit<
    Parameters<typeof createPresenterService>[0],
    "liveState"
  > & { durable: PulseDurableStore };
};

export type PulseSocketServerHandle = {
  io: SocketIOServer;
  liveState: ReturnType<typeof createPulseLiveState>;
  /** Projects and delivers an incremental event strictly to authorized sockets for that quiz. */
  deliverEvent: (event: PulseSourceEvent) => number;
  /** Sends a role-projected snapshot directly to one user's active tabs on a quiz. */
  deliverSnapshotToUser: (
    quizId: string,
    actor: Pick<PulseVerifiedActor, "kind" | "id">,
    source: PulseSourceQuizState,
  ) => number;
  /** Notifies a quiz room (or one user's tabs) to request a fresh authorized snapshot. */
  deliverSnapshotRequired: (input: {
    quizId: string;
    reason: PulseSnapshotRequiredReason;
    currentVersion?: number;
    targetActor?: Pick<PulseVerifiedActor, "kind" | "id">;
  }) => number;
  /**
   * Re-checks permissions for all active tabs of a user on a quiz:
   * - If revoked/removed/blocked: leaves all rooms, sends generic access-ended, disconnects.
   * - If role/presenter claim changed: swaps rooms immediately and sends refreshed snapshot.
   */
  refreshUserAccess: (
    quizId: string,
    actor: Pick<PulseVerifiedActor, "kind" | "id">,
  ) => Promise<{ updated: number; revoked: number }>;
  /** Immediately removes all active tabs of a user from a quiz and disconnects them. */
  revokeUserAccess: (
    quizId: string,
    actor: Pick<PulseVerifiedActor, "kind" | "id">,
  ) => Promise<number>;
  /** Closes the Socket.IO server cleanly (used on shutdown and tests). */
  close: () => Promise<void>;
};

const globalForPulse = globalThis as typeof globalThis & {
  __pulseSocketServerHandle?: PulseSocketServerHandle;
};

function safeCall(fn: (() => void | Promise<void>) | undefined) {
  if (!fn) return;
  try {
    const result = fn();
    if (result && typeof result.catch === "function") {
      result.catch(() => undefined);
    }
  } catch {
    // Lifecycle hooks must never crash socket teardown or delivery.
  }
}

function getRequestId(raw: unknown): string {
  if (
    raw &&
    typeof raw === "object" &&
    typeof (raw as { requestId?: unknown }).requestId === "string"
  ) {
    const id = (raw as { requestId: string }).requestId;
    if (/^[a-zA-Z0-9._:-]{1,128}$/.test(id)) return id;
  }
  return "unknown";
}

/**
 * Creates and attaches a single-process Pulse Socket.IO server to `httpServer`.
 * Pass `singleton: true` in production so it attaches at most once per Node.js process.
 */
export function attachPulseSocketServer(
  httpServer: HttpServer,
  options: PulseSocketServerOptions & { singleton?: boolean },
): PulseSocketServerHandle {
  if (options.singleton && globalForPulse.__pulseSocketServerHandle) {
    return globalForPulse.__pulseSocketServerHandle;
  }

  const now = options.now ?? (() => Date.now());
  const isoNow = () => new Date(now()).toISOString();

  const io = new SocketIOServer(httpServer, {
    path: options.path ?? "/api/pulse/socket",
    ...(options.corsOrigins
      ? {
          cors: { origin: options.corsOrigins, credentials: true },
          // CORS alone does not restrict browser WebSocket upgrades.
          allowRequest: (req, done) => {
            const origin = req.headers.origin;
            done(null, !origin || options.corsOrigins!.includes(origin));
          },
        }
      : {}),
  });

  // Track active sockets by `(quizId, actorKind, actorId)` for multi-tab revocation/refresh.
  const socketsByUser = new Map<string, Set<Socket>>();
  const activeSockets = new Map<string, Socket>();

  const presenterOptions =
    options.presenter ??
    (options.singleton
      ? {
          durable: createPresenterCheckpoint(),
          loadDeck: loadPresenterDeck,
          reauthorize: reauthorizePresenter,
        }
      : undefined);
  const liveState = createPulseLiveState({
    now,
    keyPrefix:
      presenterOptions && "keyPrefix" in presenterOptions
        ? presenterOptions.keyPrefix
        : undefined,
    durable: presenterOptions?.durable,
    deliverEvent: publishCommitted,
    requireSnapshot: (quizId) =>
      deliverSnapshotRequired({ quizId, reason: "continuity_uncertain" }),
  });
  const runtime =
    options.singleton && !options.presenter
      ? createPhase5Runtime(liveState, now)
      : undefined;
  const presenter = presenterOptions
    ? createPresenterService({
        ...presenterOptions,
        liveState,
        now,
        ...(runtime
          ? {
              results: runtime.results,
              closeResponses: runtime.answers.closeResponses,
            }
          : {}),
      })
    : undefined;
  const loadState =
    options.loadQuizState ??
    (async (quizId: string, actorId?: string) => {
      const live = await liveState.loadQuizState(quizId, actorId);
      if (live || !presenterOptions) return live;
      const quiz = await presenterOptions.loadDeck(quizId);
      if (!quiz) return null;
      if (
        "checkpoint" in quiz &&
        (quiz.checkpoint as { liveVersion?: number | null })?.liveVersion !=
          null
      ) {
        throw new Error("Committed quiz state unavailable");
      }
      if (quiz.status !== "lobby_open") {
        return {
          quizId,
          status: quiz.status,
          version: 0,
          serverTime: isoNow(),
          activePresenterId: null,
        };
      }
      await liveState.initialize(quizId, {
        status: quiz.status,
        activePresenterId: null,
      });
      return liveState.loadQuizState(quizId, actorId);
    });

  async function resolveViewer(
    input: Parameters<PulseMembershipResolver["resolveViewer"]>[0],
  ) {
    const result = await options.membershipResolver.resolveViewer(input);
    if (!presenter || !result.ok || result.viewer.actor.kind !== "host")
      return result;
    try {
      const state = await loadState(input.quizId);
      const lease = state?.presenterLease;
      return {
        ok: true as const,
        viewer: {
          ...result.viewer,
          isPresenter:
            isPresenterHost(result.viewer) &&
            lease?.hostId === result.viewer.actor.id &&
            lease.expiresAt > now(),
        },
      };
    } catch {
      return {
        ok: false as const,
        error: makePulseRealtimeError(
          "PULSE_REALTIME_UNAVAILABLE",
          "Live state unavailable.",
        ),
      };
    }
  }

  function dropControl(data: PulseSocketData, viewer: PulseViewer | null) {
    const control = data.control;
    data.control = undefined;
    if (control && viewer)
      safeCall(() => presenter?.leave(viewer, control.id, control.ownershipId));
  }

  async function publishCommitted(event: PulseSourceEvent) {
    if (
      presenter &&
      (event.type === "presenter.changed" ||
        event.type === "quiz.presenter_transition")
    ) {
      const actors = new Map<string, PulseVerifiedActor>();
      for (const socket of activeSockets.values()) {
        const { viewer } = socket.data as PulseSocketData;
        if (viewer?.quizId === event.quizId && viewer.actor.kind === "host") {
          actors.set(viewer.actor.id, viewer.actor);
        }
      }
      for (const actor of actors.values())
        await refreshUserAccess(event.quizId, actor);
    }
    deliverEvent(event);
    if (runtime && event.type === "quiz.presenter_transition")
      await runtime.sync(event.quizId);
  }

  // Each socket may have a different visible history, even within one room.
  type Stream = {
    seen: number;
    visible: number;
    pending?: PulseSourceEvent[];
    stale?: boolean;
  };
  const streams = new WeakMap<Socket, Stream>();

  function sendUpdate(
    socket: Socket,
    viewer: PulseViewer,
    event: PulseSourceEvent,
  ): boolean {
    const stream = streams.get(socket);
    if (!stream || stream.stale) return false;
    if (stream.pending && stream.pending.length < 256) {
      stream.pending.push(event);
      return false;
    }
    if (event.version <= stream.seen) return false;
    if (stream.pending || event.version !== stream.seen + 1) {
      stream.stale = true;
      stream.pending = undefined;
      socket.emit("snapshot.required", {
        type: "snapshot.required",
        quizId: viewer.quizId,
        reason: "gap_detected",
        currentVersion: event.version,
        serverTime: isoNow(),
      } satisfies PulseSnapshotRequired);
      return false;
    }
    stream.seen = event.version;
    const projected = projectEvent(viewer, event);
    if (!projected) return false;
    projected.prevVisibleVersion = stream.visible;
    stream.visible = event.version;
    socket.emit("pulse.event", projected);
    return true;
  }

  function sendSnapshot(
    socket: Socket,
    viewer: PulseViewer,
    source: PulseSourceQuizState,
    requestId?: string,
  ) {
    const pending = streams.get(socket)?.pending ?? [];
    const snapshot = projectSnapshot(viewer, source);
    const data = socket.data as PulseSocketData;
    if (data.control) {
      data.control.ownershipId =
        viewer.isPresenter && viewer.actor.id === source.presenterLease?.hostId
          ? source.presenterLease.ownershipId
          : undefined;
      snapshot.state = { ...snapshot.state, connectionId: data.control.id };
    }
    streams.set(socket, { seen: source.version, visible: source.version });
    socket.emit("pulse.snapshot", {
      ...snapshot,
      ...(requestId ? { requestId } : {}),
    });
    for (const event of pending) sendUpdate(socket, viewer, event);
  }

  async function syncSocket(
    socket: Socket,
    viewer: PulseViewer,
    requestId?: string,
  ) {
    const stream: Stream = { seen: -1, visible: -1, pending: [] };
    streams.set(socket, stream);
    const active = () =>
      socket.connected &&
      streams.get(socket) === stream &&
      !stream.stale &&
      (socket.data as PulseSocketData).viewer === viewer;
    let missing = false;
    try {
      const source = await loadState(
        viewer.quizId,
        viewer.actor.kind === "participant" ? viewer.actor.id : undefined,
      );
      if (!active()) return;
      if (source && source.quizId === viewer.quizId) {
        if (runtime) await runtime.enrich(source, viewer);
        if (!active()) return;
        sendSnapshot(socket, viewer, source, requestId);
        return true;
      }
      missing = !source;
    } catch {
      if (!active()) return;
    }
    streams.delete(socket);
    if (requestId) {
      socket.emit("pulse.ack", {
        type: "pulse.ack",
        ok: false,
        quizId: viewer.quizId,
        requestId,
        serverTime: isoNow(),
        replayed: false,
        error: missing
          ? makePulseRealtimeError(
              "PULSE_QUIZ_NOT_FOUND",
              "Pulse quiz not found.",
            )
          : makePulseRealtimeError(
              "PULSE_REALTIME_UNAVAILABLE",
              "Live state unavailable.",
            ),
      } satisfies PulseAck);
    }
    if (!requestId) {
      socket.emit("snapshot.required", {
        type: "snapshot.required",
        quizId: viewer.quizId,
        reason: "continuity_uncertain",
        serverTime: isoNow(),
      } satisfies PulseSnapshotRequired);
    }
    return false;
  }

  function indexSocket(socket: Socket, viewer: PulseViewer) {
    const key = viewerIdentityKey(viewer.quizId, viewer.actor);
    let set = socketsByUser.get(key);
    if (!set) {
      set = new Set();
      socketsByUser.set(key, set);
    }
    set.add(socket);
  }

  function unindexSocket(socket: Socket, viewer: PulseViewer | null) {
    if (!viewer) return;
    const key = viewerIdentityKey(viewer.quizId, viewer.actor);
    const set = socketsByUser.get(key);
    if (!set) return;
    set.delete(socket);
    if (set.size === 0) socketsByUser.delete(key);
  }

  async function leaveCurrentQuiz(socket: Socket, emitLeaveHook = true) {
    const data = socket.data as PulseSocketData;
    if (!data.quizId) return;
    const prevQuizId = data.quizId;
    const prevViewer = data.viewer;
    dropControl(data, prevViewer);
    streams.delete(socket);
    for (const room of data.joinedRooms) {
      await socket.leave(room);
    }
    unindexSocket(socket, prevViewer);
    data.quizId = null;
    data.viewer = null;
    data.joinedRooms = [];
    if (emitLeaveHook && prevViewer) {
      safeCall(() =>
        options.hooks?.onLeave?.({
          socketId: socket.id,
          quizId: prevQuizId,
          viewer: prevViewer,
          leftAt: isoNow(),
        }),
      );
    }
  }

  async function revokeSocket(
    socket: Socket,
    reason: "removed_or_blocked" | "revoked",
  ) {
    const data = socket.data as PulseSocketData;
    const quizId = data.quizId;
    const viewer = data.viewer;
    dropControl(data, viewer);
    streams.delete(socket);
    for (const room of data.joinedRooms) {
      await socket.leave(room);
    }
    unindexSocket(socket, viewer);
    data.quizId = null;
    data.viewer = null;
    data.joinedRooms = [];

    socket.emit("pulse.access.ended", {
      type: "pulse.access.ended",
      ...(quizId ? { quizId } : {}),
      serverTime: isoNow(),
      message: PULSE_ACCESS_ENDED_MESSAGE,
    });
    if (quizId && viewer) {
      safeCall(() =>
        options.hooks?.onAccessRevoked?.({
          socketId: socket.id,
          quizId,
          viewer,
          reason,
          revokedAt: isoNow(),
        }),
      );
    }
    socket.disconnect(true);
  }

  // Handshake authentication: derives identity on the server, never trusts client role/userId.
  io.use((socket, next) => {
    const rawAuth =
      socket.handshake.auth && typeof socket.handshake.auth === "object"
        ? (socket.handshake.auth as Record<string, unknown>)
        : {};
    const quizId =
      typeof rawAuth.quizId === "string" ? rawAuth.quizId : undefined;

    void options.identityResolver
      .resolveIdentity({
        headers: socket.handshake.headers,
        auth: rawAuth,
        quizId,
      })
      .then((resolved) => {
        if (!resolved.ok) {
          const error = new Error(resolved.error.message) as Error & {
            data?: unknown;
          };
          error.data = resolved.error;
          next(error);
          return;
        }
        socket.data = {
          identity: resolved.identity,
          quizId: null,
          viewer: null,
          joinedRooms: [],
        } satisfies PulseSocketData;
        next();
      })
      .catch(() => {
        const error = new Error("Authentication unavailable.") as Error & {
          data?: unknown;
        };
        error.data = makePulseRealtimeError(
          "PULSE_REALTIME_UNAVAILABLE",
          "Authentication unavailable.",
        );
        next(error);
      });
  });

  io.on("connection", (socket) => {
    activeSockets.set(socket.id, socket);
    const data = socket.data as PulseSocketData;
    const heartbeat = presenter
      ? setInterval(() => {
          const { viewer, control } = data;
          if (viewer && control)
            safeCall(async () => {
              const membership = await resolveViewer({
                quizId: viewer.quizId,
                identity: data.identity,
                requestPresenterView: viewer.isPresenterView,
              });
              if (data.viewer !== viewer || data.control !== control) return;
              if (!membership.ok && !membership.error.retryable) {
                await revokeSocket(socket, "removed_or_blocked");
                return;
              }
              if (!membership.ok) return;
              if (
                !isPresenterHost(membership.viewer) ||
                viewer.isPresenter !== membership.viewer.isPresenter
              ) {
                await replaceViewer(socket, membership.viewer);
                await syncSocket(socket, membership.viewer);
              }
              if (data.control === control)
                await presenter.heartbeat(membership.viewer, control.id);
            });
        }, 10_000)
      : undefined;
    heartbeat?.unref();
    safeCall(() =>
      options.hooks?.onConnect?.({
        socketId: socket.id,
        identity: data.identity,
        connectedAt: isoNow(),
      }),
    );

    let joinGeneration = 0;
    const onJoin = async (raw: unknown) => {
      const parsed = parsePulseMessage(pulseJoinMessageSchema, raw);
      if (!parsed.ok) {
        socket.emit("pulse.ack", {
          type: "pulse.ack",
          ok: false,
          requestId: getRequestId(raw),
          serverTime: isoNow(),
          replayed: false,
          error: parsed.error,
        } satisfies PulseAck);
        return;
      }

      const generation = ++joinGeneration;
      const rawObj = raw as Record<string, unknown>;
      const requestPresenterView = rawObj.presenterView === true;
      const membership = await resolveViewer({
        quizId: parsed.data.quizId,
        identity: data.identity,
        requestPresenterView,
      });
      if (!socket.connected || generation !== joinGeneration) return;

      if (!membership.ok) {
        socket.emit("pulse.ack", {
          type: "pulse.ack",
          ok: false,
          quizId: parsed.data.quizId,
          requestId: parsed.data.requestId,
          serverTime: isoNow(),
          replayed: false,
          error: membership.error,
        } satisfies PulseAck);
        return;
      }

      // Drop any previous quiz/role subscriptions before joining new server-derived rooms.
      await leaveCurrentQuiz(socket, true);
      const viewer = membership.viewer;
      if (presenter && isPresenterHost(viewer)) {
        const id = randomUUID();
        let registered = false;
        try {
          registered = await presenter.join(viewer, id);
        } catch {
          // A pending transition or unavailable presence store blocks control registration.
        }
        if (!registered || generation !== joinGeneration || !socket.connected) {
          if (registered) safeCall(() => presenter.leave(viewer, id));
          if (socket.connected && generation === joinGeneration)
            socket.emit("pulse.ack", {
              type: "pulse.ack",
              ok: false,
              quizId: viewer.quizId,
              requestId: parsed.data.requestId,
              serverTime: isoNow(),
              replayed: false,
              error: makePulseRealtimeError(
                "PULSE_REALTIME_UNAVAILABLE",
                "Host connection unavailable.",
              ),
            } satisfies PulseAck);
          return;
        }
        data.control = { id };
      }
      const rooms = deriveRoomsForViewer(viewer);
      for (const room of rooms) {
        await socket.join(room);
      }
      data.quizId = viewer.quizId;
      data.viewer = viewer;
      data.joinedRooms = rooms;
      indexSocket(socket, viewer);

      safeCall(() =>
        options.hooks?.onJoin?.({
          socketId: socket.id,
          quizId: viewer.quizId,
          viewer,
          joinedAt: isoNow(),
        }),
      );

      const synced = await syncSocket(socket, viewer, parsed.data.requestId);
      if (!synced) {
        if (synced === false && data.viewer === viewer)
          await leaveCurrentQuiz(socket);
        return;
      }
      // Only acknowledge a successful join once the initial state is available.
      socket.emit("pulse.ack", {
        type: "pulse.ack",
        ok: true,
        quizId: viewer.quizId,
        requestId: parsed.data.requestId,
        serverTime: isoNow(),
        replayed: false,
        result: {
          role: viewer.actor.role,
          isPresenter: viewer.isPresenter,
        },
      } satisfies PulseAck);
    };

    const onLeave = async (raw: unknown) => {
      joinGeneration++;
      const requestId = getRequestId(raw);
      const quizId = data.quizId ?? undefined;
      await leaveCurrentQuiz(socket, true);
      socket.emit("pulse.ack", {
        type: "pulse.ack",
        ok: true,
        ...(quizId ? { quizId } : {}),
        requestId,
        serverTime: isoNow(),
        replayed: false,
      } satisfies PulseAck);
    };

    const onSnapshotRequest = async (raw: unknown) => {
      const parsed = parsePulseMessage(pulseSnapshotRequestSchema, raw);
      if (!parsed.ok) {
        socket.emit("pulse.ack", {
          type: "pulse.ack",
          ok: false,
          requestId: getRequestId(raw),
          serverTime: isoNow(),
          replayed: false,
          error: parsed.error,
        } satisfies PulseAck);
        return;
      }

      const current = data.viewer;
      if (!current || data.quizId !== parsed.data.quizId) {
        socket.emit("pulse.ack", {
          type: "pulse.ack",
          ok: false,
          quizId: parsed.data.quizId,
          requestId: parsed.data.requestId,
          serverTime: isoNow(),
          replayed: false,
          error: makePulseRealtimeError(
            "PULSE_NOT_AUTHORIZED",
            "Join this quiz first.",
          ),
        } satisfies PulseAck);
        return;
      }
      const membership = await resolveViewer({
        quizId: parsed.data.quizId,
        identity: data.identity,
        requestPresenterView: data.viewer?.isPresenterView,
      });
      if (!membership.ok) {
        if (data.quizId === parsed.data.quizId && !membership.error.retryable) {
          await revokeSocket(socket, "removed_or_blocked");
        } else {
          socket.emit("pulse.ack", {
            type: "pulse.ack",
            ok: false,
            quizId: parsed.data.quizId,
            requestId: parsed.data.requestId,
            serverTime: isoNow(),
            replayed: false,
            error: membership.error,
          } satisfies PulseAck);
        }
        return;
      }

      if (data.viewer !== current) return;
      await replaceViewer(socket, membership.viewer);
      await syncSocket(socket, membership.viewer, parsed.data.requestId);
    };

    const onCommand = async (raw: unknown) => {
      const receivedAt = now();
      const parsed = parsePulseMessage(pulseCommandMessageSchema, raw);
      if (!parsed.ok) {
        socket.emit("pulse.ack", {
          type: "pulse.ack",
          ok: false,
          requestId: getRequestId(raw),
          serverTime: isoNow(),
          replayed: false,
          error: parsed.error,
        } satisfies PulseAck);
        return;
      }

      // Always re-verify current membership, role, removal, and block status on commands.
      const membership = await resolveViewer({
        quizId: parsed.data.quizId,
        identity: data.identity,
        requestPresenterView: data.viewer?.isPresenterView,
      });
      if (!membership.ok) {
        if (data.quizId === parsed.data.quizId && !membership.error.retryable) {
          await revokeSocket(socket, "removed_or_blocked");
          return;
        }
        socket.emit("pulse.ack", {
          type: "pulse.ack",
          ok: false,
          quizId: parsed.data.quizId,
          requestId: parsed.data.requestId,
          idempotencyKey: parsed.data.idempotencyKey,
          command: parsed.data.command,
          serverTime: isoNow(),
          replayed: false,
          error: membership.error,
        } satisfies PulseAck);
        return;
      }

      if (presenter && isPresenterCommand(parsed.data.command)) {
        const id =
          data.quizId === parsed.data.quizId ? data.control?.id : undefined;
        const ack = await presenter.handle(raw, membership.viewer, id ?? "");
        socket.emit("pulse.ack", ack);
        return;
      }

      if (!canViewerPerformCommand(membership.viewer, parsed.data.command)) {
        socket.emit("pulse.ack", {
          type: "pulse.ack",
          ok: false,
          quizId: parsed.data.quizId,
          requestId: parsed.data.requestId,
          idempotencyKey: parsed.data.idempotencyKey,
          command: parsed.data.command,
          serverTime: isoNow(),
          replayed: false,
          error: makePulseRealtimeError(
            "PULSE_NOT_AUTHORIZED",
            "You do not have permission to perform this action.",
          ),
        } satisfies PulseAck);
        return;
      }

      if (runtime && parsed.data.command === runtime.answers.command) {
        const ack = await runtime.answers.handleSubmit(raw, membership.viewer, {
          receivedAt,
        });
        socket.emit("pulse.ack", ack);
        return;
      }
      if (!options.handleCommand) {
        socket.emit("pulse.ack", {
          type: "pulse.ack",
          ok: false,
          quizId: parsed.data.quizId,
          requestId: parsed.data.requestId,
          idempotencyKey: parsed.data.idempotencyKey,
          command: parsed.data.command,
          serverTime: isoNow(),
          replayed: false,
          error: makePulseRealtimeError(
            "PULSE_REALTIME_UNAVAILABLE",
            "Command handler is not configured.",
          ),
        } satisfies PulseAck);
        return;
      }

      const ack = await options.handleCommand(raw, membership.viewer, {
        receivedAt,
      });
      // Individual acknowledgements are strictly private to the requesting socket.
      socket.emit("pulse.ack", ack);
    };

    const onDisconnect = (reason: string) => {
      const prevQuizId = data.quizId;
      const prevViewer = data.viewer;
      if (heartbeat) clearInterval(heartbeat);
      dropControl(data, prevViewer);
      unindexSocket(socket, prevViewer);
      activeSockets.delete(socket.id);
      data.quizId = null;
      data.viewer = null;
      data.joinedRooms = [];
      socket.off("pulse.join", onJoin);
      socket.off("pulse.leave", onLeave);
      socket.off("pulse.snapshot.request", onSnapshotRequest);
      socket.off("pulse.command", onCommand);
      safeCall(() =>
        options.hooks?.onDisconnect?.({
          socketId: socket.id,
          identity: data.identity,
          quizId: prevQuizId,
          viewer: prevViewer,
          reason,
          disconnectedAt: isoNow(),
        }),
      );
    };

    socket.on("pulse.join", onJoin);
    socket.on("pulse.leave", onLeave);
    socket.on("pulse.snapshot.request", onSnapshotRequest);
    socket.on("pulse.command", onCommand);
    socket.once("disconnect", onDisconnect);
  });

  function deliverEvent(event: PulseSourceEvent): number {
    let delivered = 0;
    const baseRoom = pulseQuizRoom(event.quizId);
    for (const socket of activeSockets.values()) {
      const data = socket.data as PulseSocketData;
      if (data.quizId !== event.quizId || !data.viewer) continue;
      if (!data.joinedRooms.includes(baseRoom)) continue;
      if (sendUpdate(socket, data.viewer, event)) delivered += 1;
    }
    return delivered;
  }

  function deliverSnapshotToUser(
    quizId: string,
    actor: Pick<PulseVerifiedActor, "kind" | "id">,
    source: PulseSourceQuizState,
  ): number {
    const set = socketsByUser.get(viewerIdentityKey(quizId, actor));
    if (!set) return 0;
    let delivered = 0;
    for (const socket of set) {
      const data = socket.data as PulseSocketData;
      if (!data.viewer || data.quizId !== quizId || source.quizId !== quizId)
        continue;
      if ((streams.get(socket)?.seen ?? -1) > source.version) continue;
      sendSnapshot(socket, data.viewer, source);
      delivered += 1;
    }
    return delivered;
  }

  function deliverSnapshotRequired(input: {
    quizId: string;
    reason: PulseSnapshotRequiredReason;
    currentVersion?: number;
    targetActor?: Pick<PulseVerifiedActor, "kind" | "id">;
  }): number {
    const packet: PulseSnapshotRequired = {
      type: "snapshot.required",
      quizId: input.quizId,
      reason: input.reason,
      serverTime: isoNow(),
      ...(input.currentVersion !== undefined
        ? { currentVersion: input.currentVersion }
        : {}),
    };
    if (input.targetActor) {
      const set = socketsByUser.get(
        viewerIdentityKey(input.quizId, input.targetActor),
      );
      if (!set) return 0;
      for (const socket of set) socket.emit("snapshot.required", packet);
      return set.size;
    }
    const baseRoom = pulseQuizRoom(input.quizId);
    io.to(baseRoom).emit("snapshot.required", packet);
    return io.sockets.adapter.rooms.get(baseRoom)?.size ?? 0;
  }

  async function replaceViewer(socket: Socket, viewer: PulseViewer) {
    const data = socket.data as PulseSocketData;
    if (!isPresenterHost(viewer)) dropControl(data, data.viewer);
    const rooms = deriveRoomsForViewer(viewer);
    streams.delete(socket);
    unindexSocket(socket, data.viewer);
    for (const room of data.joinedRooms) {
      if (!rooms.includes(room)) await socket.leave(room);
    }
    for (const room of rooms) {
      if (!data.joinedRooms.includes(room)) await socket.join(room);
    }
    if (!socket.connected || data.quizId !== viewer.quizId) return;
    data.viewer = viewer;
    data.joinedRooms = rooms;
    indexSocket(socket, viewer);
  }

  async function refreshUserAccess(
    quizId: string,
    actor: Pick<PulseVerifiedActor, "kind" | "id">,
  ): Promise<{ updated: number; revoked: number }> {
    const key = viewerIdentityKey(quizId, actor);
    const set = socketsByUser.get(key);
    if (!set || set.size === 0) return { updated: 0, revoked: 0 };

    // Copy because revoke/reindex mutates the set.
    const targets = [...set];
    let updated = 0;
    let revoked = 0;

    for (const socket of targets) {
      const data = socket.data as PulseSocketData;
      if (data.quizId !== quizId || !data.viewer) continue;
      const current = data.viewer;
      streams.delete(socket);
      const membership = await resolveViewer({
        quizId,
        identity: data.identity,
        requestPresenterView: data.viewer?.isPresenterView,
      });

      if (data.viewer !== current) continue;
      if (!membership.ok) {
        await revokeSocket(socket, "removed_or_blocked");
        revoked += 1;
        continue;
      }

      await replaceViewer(socket, membership.viewer);
      await syncSocket(socket, membership.viewer);
      updated += 1;
    }

    return { updated, revoked };
  }

  async function revokeUserAccess(
    quizId: string,
    actor: Pick<PulseVerifiedActor, "kind" | "id">,
  ): Promise<number> {
    const set = socketsByUser.get(viewerIdentityKey(quizId, actor));
    if (!set || set.size === 0) return 0;
    const targets = [...set];
    for (const socket of targets) {
      await revokeSocket(socket, "revoked");
    }
    return targets.length;
  }

  async function close() {
    for (const socket of [...activeSockets.values()]) {
      socket.disconnect(true);
    }
    activeSockets.clear();
    socketsByUser.clear();
    await new Promise<void>((resolve) => {
      io.close(() => resolve());
    });
    if (options.singleton) {
      runtime?.shutdown();
      delete globalForPulse.__pulseSocketServerHandle;
      setPresenterBackendLiveState();
    }
  }

  const handle: PulseSocketServerHandle = {
    io,
    liveState,
    deliverEvent,
    deliverSnapshotToUser,
    deliverSnapshotRequired,
    refreshUserAccess,
    revokeUserAccess,
    close,
  };

  if (options.singleton) {
    globalForPulse.__pulseSocketServerHandle = handle;
    setPresenterBackendLiveState(liveState);
  }

  return handle;
}
