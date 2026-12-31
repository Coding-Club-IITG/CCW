import { createStore } from "zustand/vanilla";
import type { z } from "zod";

import {
  PULSE_COMMAND_PERMISSION_CHECKS,
  PULSE_VIEWER_PERMISSIONS,
  type PulseViewerKind,
} from "@/lib/pulse/realtime/permissions";
import {
  createCommandMessage,
  evaluateVersionContinuity,
  makePulseRealtimeError,
  newRequestId,
  pulseAckSchema,
  pulseEventEnvelopeSchema,
  pulseIncrementalEventSchema,
  pulseRealtimeErrorSchema,
  pulseSnapshotRequiredSchema,
  pulseSnapshotSchema,
  type PulseAck,
  type PulseEventEnvelope,
  type PulseRealtimeError,
  type PulseSnapshot,
} from "@/lib/pulse/realtime/protocol";
import { PULSE_ACCESS_ENDED_MESSAGE } from "@/lib/pulse/roomLookup";

/**
 * - `connecting`: first attempt for this quiz.
 * - `synchronized`: permissions and state are current. Controls may be enabled.
 * - `reconnecting`: the connection or version continuity was lost; recovering.
 * - `access_denied`: the server refused access. Private state is cleared and
 *   automatic retries stop.
 * - `failed`: another permanent error, such as a quiz that does not exist.
 */
export type PulseSyncStatus =
  | "idle"
  | "connecting"
  | "synchronized"
  | "reconnecting"
  | "access_denied"
  | "failed";

export type PulseClientState = {
  quizId: string | null;
  status: PulseSyncStatus;
  role: PulseViewerKind | null;
  lastReceivedVersion: number | null;
  quiz: PulseSnapshot["quiz"] | null;
  /** Role-scoped state from the snapshot, kept current by updates. */
  view: Record<string, unknown>;
  /**
   * Server clock minus this device's clock, from the latest snapshot. Add it
   * to `Date.now()` to compare against server deadlines.
   */
  serverClockOffsetMs: number;
  error: PulseRealtimeError | null;
};

/** The part of a Socket.IO client this store needs; tests supply a fake. */
export type PulseTransport = {
  on(event: string, listener: (payload: unknown) => void): unknown;
  off(): unknown;
  emit(event: string, payload: unknown): unknown;
  connect(): unknown;
  disconnect(): unknown;
};

export type PulseClientOptions = {
  /** Must return a new, unconnected transport with its own reconnection disabled. */
  createTransport: (auth: Record<string, unknown>) => PulseTransport;
  /** Runs before every attempt, so each reconnect presents current credentials. */
  getAuth?: (
    quizId: string,
  ) => Record<string, unknown> | Promise<Record<string, unknown>>;
  presenterView?: boolean;
};

/** Longest wait for a connection plus snapshot, or for a requested snapshot. */
export const PULSE_SYNC_TIMEOUT_MS = 10_000;
export const PULSE_RETRY_BASE_MS = 500;
export const PULSE_RETRY_MAX_MS = 15_000;
const MAX_BUFFERED_EVENTS = 256;

export const INITIAL_PULSE_CLIENT_STATE: PulseClientState = {
  quizId: null,
  status: "idle",
  role: null,
  lastReceivedVersion: null,
  quiz: null,
  view: {},
  serverClockOffsetMs: 0,
  error: null,
};

/** True only when the client is synchronized and the role allows `command`. */
export function canSendPulseCommand(
  state: PulseClientState,
  command: string,
): boolean {
  if (state.status !== "synchronized" || !state.role) return false;
  const check = PULSE_COMMAND_PERMISSION_CHECKS[command];
  return check ? check(PULSE_VIEWER_PERMISSIONS[state.role]) : false;
}

function roleOf(snapshot: PulseSnapshot): PulseViewerKind | null {
  const role = snapshot.state?.viewerRole;
  return typeof role === "string" &&
    Object.hasOwn(PULSE_VIEWER_PERMISSIONS, role)
    ? (role as PulseViewerKind)
    : null;
}

function isHostKind(role: PulseViewerKind | null): boolean {
  return role !== null && role !== "participant" && role !== "guest";
}

/** Returns the changed fields, or null for an event this client cannot apply. */
function reduceEvent(
  state: PulseClientState,
  envelope: PulseEventEnvelope,
): Partial<PulseClientState> | null {
  const parsed = pulseIncrementalEventSchema.safeParse(envelope);
  if (!parsed.success) return null;
  const event = parsed.data;
  switch (event.type) {
    case "presenter.changed":
    case "quiz.presenter_transition":
      return null;
    case "participant.scored":
      return {
        view: {
          ...state.view,
          ...(event.payload.results === null ? { results: null } : {}),
          self: { ...(state.view.self as object), score: event.payload.score },
        },
      };
    case "quiz.results.updated":
      return { view: { ...state.view, results: event.payload.results } };
    case "quiz.aggregates.updated": {
      const { results, ...aggregates } = event.payload;
      return {
        view: {
          ...state.view,
          ...(results === null ? { results } : {}),
          aggregates,
        },
      };
    }
    case "quiz.state.changed":
      return { quiz: { status: event.payload.status } };
    case "counter.incremented":
      return { view: { ...state.view, counter: event.payload.value } };
    case "quiz.timer.updated":
      return {
        quiz: { status: event.payload.status },
        view: { ...state.view, timer: event.payload.timer },
      };
  }
}

/** Everything that belongs to one connection attempt and dies with it. */
type Connection = {
  quizId: string;
  transport: PulseTransport | null;
  /** The join or snapshot request being waited on. */
  pendingRequestId: string | null;
  hasSnapshot: boolean;
  /** Another snapshot is needed once the pending one arrives. */
  resyncAgain: boolean;
  buffer: PulseEventEnvelope[];
  deadline?: ReturnType<typeof setTimeout>;
  /** Sent commands by request ID, each waiting for its acknowledgement. */
  commands: Map<string, (ack?: PulseAck) => void>;
};

/**
 * Keeps one quiz synchronized with the server. Every attempt uses a new
 * transport, and callbacks from any attempt other than `current` are ignored.
 */
export function createPulseClientStore(options: PulseClientOptions) {
  const store = createStore<PulseClientState>(() => INITIAL_PULSE_CLIENT_STATE);
  const { getState, setState } = store;
  let current: Connection | null = null;
  let retryTimer: ReturnType<typeof setTimeout> | undefined;
  let failures = 0;

  /* ---------- Connection lifecycle ---------- */

  function teardown() {
    clearTimeout(retryTimer);
    const connection = current;
    current = null;
    if (!connection) return;
    clearTimeout(connection.deadline);
    connection.transport?.off();
    connection.transport?.disconnect();
    // The outcome of these commands is unknown. Callers may retry with the
    // same idempotency key after recovery.
    for (const settle of [...connection.commands.values()]) settle();
  }

  function open(quizId: string) {
    close();
    setState({ ...INITIAL_PULSE_CLIENT_STATE, quizId, status: "connecting" });
    void connect(quizId);
  }

  function close() {
    if (current?.hasSnapshot) {
      current.transport?.emit("pulse.leave", { requestId: newRequestId() });
    }
    teardown();
    failures = 0;
    setState(INITIAL_PULSE_CLIENT_STATE);
  }

  /** Drops the connection and tries again with fresh credentials. */
  function reconnect() {
    const { quizId } = getState();
    teardown();
    if (!quizId) return;
    setState({ status: "reconnecting" });
    const ceiling = Math.min(
      PULSE_RETRY_MAX_MS,
      PULSE_RETRY_BASE_MS * 2 ** failures++,
    );
    // Jitter stops a whole quiz from reconnecting at the same instant.
    retryTimer = setTimeout(
      () => void connect(quizId),
      ceiling * (0.5 + Math.random() / 2),
    );
  }

  /** Stops for good and discards everything the old permissions allowed. */
  function stop(error: PulseRealtimeError) {
    const { quizId } = getState();
    teardown();
    setState({
      ...INITIAL_PULSE_CLIENT_STATE,
      quizId,
      status:
        error.code === "PULSE_NOT_AUTHORIZED" || error.code === "PULSE_NOT_HOST"
          ? "access_denied"
          : "failed",
      error,
    });
  }

  function handleFailure(error: PulseRealtimeError | null) {
    if (error && !error.retryable) stop(error);
    else reconnect();
  }

  function waitForSnapshot(connection: Connection) {
    clearTimeout(connection.deadline);
    connection.deadline = setTimeout(() => {
      if (connection === current) reconnect();
    }, PULSE_SYNC_TIMEOUT_MS);
  }

  async function connect(quizId: string) {
    const connection: Connection = {
      quizId,
      transport: null,
      pendingRequestId: null,
      hasSnapshot: false,
      resyncAgain: false,
      buffer: [],
      commands: new Map(),
    };
    current = connection;
    waitForSnapshot(connection);

    let auth: Record<string, unknown>;
    try {
      auth = (await options.getAuth?.(quizId)) ?? {};
    } catch {
      if (connection === current) reconnect();
      return;
    }
    if (connection !== current) return;

    const transport = options.createTransport({ ...auth, quizId });
    connection.transport = transport;
    const listen = (event: string, listener: (payload: unknown) => void) =>
      transport.on(event, (payload) => {
        if (connection === current) listener(payload);
      });

    listen("connect", () => sendJoin(connection));
    listen("connect_error", (error) => {
      // Handshake refusals carry a Pulse error; plain network failures do not.
      const parsed = pulseRealtimeErrorSchema.safeParse(
        (error as { data?: unknown } | undefined)?.data,
      );
      handleFailure(parsed.success ? parsed.data : null);
    });
    listen("disconnect", reconnect);
    listen("pulse.ack", (raw) => onAck(connection, raw));
    listen("pulse.snapshot", (raw) => onSnapshot(connection, raw));
    listen("pulse.event", (raw) => onEvent(connection, raw));
    listen("snapshot.required", (raw) => onSnapshotRequired(connection, raw));
    listen("pulse.access.ended", (raw) => {
      const endedQuizId = (raw as { quizId?: unknown } | undefined)?.quizId;
      if (endedQuizId !== undefined && endedQuizId !== quizId) return;
      stop(
        makePulseRealtimeError(
          "PULSE_NOT_AUTHORIZED",
          PULSE_ACCESS_ENDED_MESSAGE,
        ),
      );
    });
    transport.connect();
  }

  function sendJoin(connection: Connection) {
    connection.pendingRequestId = newRequestId();
    connection.transport?.emit("pulse.join", {
      type: "pulse.join",
      quizId: connection.quizId,
      requestId: connection.pendingRequestId,
      ...(options.presenterView ? { presenterView: true } : {}),
    });
  }

  /* ---------- Snapshots and updates ---------- */

  function parseFor<T extends { quizId?: string }>(
    connection: Connection,
    schema: z.ZodType<T>,
    raw: unknown,
  ): T | null {
    const parsed = schema.safeParse(raw);
    if (!parsed.success) return null;
    const { quizId } = parsed.data;
    return quizId === undefined || quizId === connection.quizId
      ? parsed.data
      : null;
  }

  function requestSnapshot(connection: Connection) {
    if (connection.pendingRequestId || !connection.hasSnapshot) {
      connection.resyncAgain = true;
      return;
    }
    connection.resyncAgain = false;
    connection.pendingRequestId = newRequestId();
    setState({ status: "reconnecting" });
    waitForSnapshot(connection);
    connection.transport?.emit("pulse.snapshot.request", {
      type: "pulse.snapshot.request",
      quizId: connection.quizId,
      requestId: connection.pendingRequestId,
      lastSeenVersion: getState().lastReceivedVersion ?? undefined,
    });
  }

  /** The only place where a snapshot replaces local state. */
  function onSnapshot(connection: Connection, raw: unknown) {
    const snapshot = parseFor(connection, pulseSnapshotSchema, raw);
    if (!snapshot) return;
    // A reply to a request that was already answered or replaced is late.
    // Snapshots without a request ID are pushed by the server on role changes.
    if (
      snapshot.requestId !== undefined &&
      snapshot.requestId !== connection.pendingRequestId
    ) {
      return;
    }

    const state = getState();
    const role = roleOf(snapshot);
    const roleChanged = connection.hasSnapshot && role !== state.role;
    // Versions are only comparable within one connection. After a reconnect the
    // first authorized snapshot always wins.
    const stale =
      connection.hasSnapshot &&
      snapshot.version < (state.lastReceivedVersion ?? 0);
    if (stale && !roleChanged) {
      if (snapshot.requestId === undefined) return;
      connection.pendingRequestId = null;
      requestSnapshot(connection);
      return;
    }

    // Hosts and participants have separate server identities.
    const identityChanged =
      roleChanged && isHostKind(role) !== isHostKind(state.role);
    if (roleChanged) {
      // Buffered events were filtered for the old role, so do not replay them.
      if (connection.buffer.some((e) => e.version > snapshot.version)) {
        connection.resyncAgain = true;
      }
      connection.buffer = [];
    }
    clearTimeout(connection.deadline);
    connection.pendingRequestId = null;
    connection.hasSnapshot = true;
    failures = 0;
    setState({
      role,
      lastReceivedVersion: snapshot.version,
      quiz: snapshot.quiz,
      view: snapshot.state ?? {},
      serverClockOffsetMs: Date.parse(snapshot.serverTime) - Date.now(),
      error: null,
    });

    const buffered = connection.buffer.sort((a, b) => a.version - b.version);
    connection.buffer = [];
    for (const event of buffered) applyEvent(connection, event);

    if (identityChanged) {
      // Old private state is already gone. Joining again moves this
      // connection's presence to the new identity and returns a new snapshot.
      connection.resyncAgain = false;
      setState({ status: "reconnecting" });
      waitForSnapshot(connection);
      sendJoin(connection);
      return;
    }
    // `stale` here means the role changed but the state is older than what we had.
    if (stale || connection.resyncAgain) requestSnapshot(connection);
    if (!connection.pendingRequestId) setState({ status: "synchronized" });
  }

  function onEvent(connection: Connection, raw: unknown) {
    const quizId = (raw as { quizId?: unknown } | undefined)?.quizId;
    if (quizId !== connection.quizId) return;
    const event = parseFor(connection, pulseEventEnvelopeSchema, raw);
    // An unreadable update for this quiz may be one we needed.
    if (event) applyEvent(connection, event);
    else requestSnapshot(connection);
  }

  function applyEvent(connection: Connection, event: PulseEventEnvelope) {
    if (connection.pendingRequestId || !connection.hasSnapshot) {
      if (connection.buffer.length < MAX_BUFFERED_EVENTS) {
        connection.buffer.push(event);
      } else {
        connection.resyncAgain = true;
      }
      return;
    }
    const state = getState();
    const result = evaluateVersionContinuity({
      lastVersion: state.lastReceivedVersion ?? 0,
      incomingVersion: event.version,
      prevVisibleVersion: event.prevVisibleVersion,
    });
    if (result.action === "ignore") return;
    const patch = result.action === "apply" ? reduceEvent(state, event) : null;
    if (!patch) {
      // A real gap, or an event type this client has no reducer for.
      requestSnapshot(connection);
      connection.buffer.push(event);
      return;
    }
    setState({ ...patch, lastReceivedVersion: event.version });
  }

  function onSnapshotRequired(connection: Connection, raw: unknown) {
    const message = parseFor(connection, pulseSnapshotRequiredSchema, raw);
    if (message) requestSnapshot(connection);
  }

  /* ---------- Acknowledgements and commands ---------- */

  function onAck(connection: Connection, raw: unknown) {
    const ack = parseFor(connection, pulseAckSchema, raw);
    if (!ack) return;
    const settle = connection.commands.get(ack.requestId);
    if (settle) {
      settle(ack);
      return;
    }
    if (ack.ok || ack.requestId !== connection.pendingRequestId) return;
    // A refused join is final. A refused snapshot request is not: rejoining
    // reauthenticates and gives a definite answer.
    if (connection.hasSnapshot) reconnect();
    else handleFailure(ack.error);
  }

  /**
   * Sends a command. When the client is not synchronized, or no answer arrives,
   * resolves to a retryable `PULSE_REALTIME_UNAVAILABLE` failure. To retry the
   * same action, pass the `idempotencyKey` from that failure, the same payload
   * and the same `expectedVersion`.
   */
  function sendCommand(
    command: string,
    payload: Record<string, unknown>,
    idempotencyKey?: string,
    options: { expectedVersion?: number } = {},
  ): Promise<PulseAck> {
    const state = getState();
    const connection = current;
    const message = createCommandMessage({
      quizId: state.quizId ?? "none",
      command,
      payload,
      idempotencyKey,
      expectedVersion: options.expectedVersion,
    });
    const unavailable = (): PulseAck => ({
      type: "pulse.ack",
      ok: false,
      requestId: message.requestId,
      idempotencyKey: message.idempotencyKey,
      command,
      serverTime: new Date().toISOString(),
      replayed: false,
      error: makePulseRealtimeError(
        "PULSE_REALTIME_UNAVAILABLE",
        "The quiz is not connected. Try again once it reconnects.",
      ),
    });
    if (!connection || !canSendPulseCommand(state, command)) {
      return Promise.resolve(unavailable());
    }
    return new Promise((resolve) => {
      const settle = (ack?: PulseAck) => {
        clearTimeout(timer);
        connection.commands.delete(message.requestId);
        resolve(ack ?? unavailable());
      };
      const timer = setTimeout(settle, PULSE_SYNC_TIMEOUT_MS);
      connection.commands.set(message.requestId, settle);
      connection.transport?.emit("pulse.command", message);
    });
  }

  return {
    store,
    open,
    close,
    sendCommand,
    /** Manual retry, for example after access is restored. */
    retry() {
      const { quizId } = getState();
      if (quizId) open(quizId);
    },
  };
}

export type PulseClientStore = ReturnType<typeof createPulseClientStore>;
