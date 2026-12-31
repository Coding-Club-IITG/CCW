"use client";

import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import { io, type Socket } from "socket.io-client";
import type {
  PulseAck,
  PulseIncrementalEvent,
  PulseSnapshot,
  PulseSnapshotRequired,
} from "@/lib/pulse/realtime/protocol";

type PacketEntry = {
  seq: number;
  receivedAt: string;
  eventName: string;
  payload: unknown;
};

type HarnessState = {
  connected: boolean;
  joined: boolean;
  quizId: string;
  actor: string;
  role: string | null;
  lastVersion: number;
  quizStatus: string | null;
  counter: number;
  question: unknown | null;
  aggregates: unknown | null;
  participants: unknown[] | null;
  qaEntries: unknown[] | null;
  selfState: unknown | null;
  accessEnded: boolean;
  accessEndedMessage: string | null;
  lastError: string | null;
  ackCount: number;
  replayedAckCount: number;
  snapshotCount: number;
  snapshotRequestCount: number;
  duplicateEventsIgnored: number;
  gapDetections: number;
  lastCommand: {
    requestId: string;
    idempotencyKey: string;
    command: string;
    payload: { delta: number };
  } | null;
  packets: PacketEntry[];
};

declare global {
  interface Window {
    __pulseHarness?: {
      getState: () => HarnessState;
      getPackets: () => PacketEntry[];
      connectAndJoin: () => void;
      disconnect: () => void;
      reconnect: () => void;
      sendCommand: (opts: {
        requestId?: string;
        idempotencyKey?: string;
        delta?: number;
      }) => void;
      retryLastCommand: (newRequestId?: string) => void;
      requestSnapshot: () => void;
    };
  }
}

function redactPacket(payload: unknown): unknown {
  if (!payload || typeof payload !== "object") return payload;
  if (Array.isArray(payload)) return payload.map(redactPacket);
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(payload)) {
    if (/token|secret|password|cookie|authorization/i.test(k)) {
      out[k] = "[REDACTED]";
    } else {
      out[k] = redactPacket(v);
    }
  }
  return out;
}

function evaluateContinuity(input: {
  lastVersion: number;
  incomingVersion: number;
  prevVisibleVersion?: number;
}): "apply" | "ignore_duplicate" | "request_snapshot" {
  if (input.incomingVersion <= input.lastVersion) {
    return "ignore_duplicate";
  }
  if (input.incomingVersion === input.lastVersion + 1) {
    return "apply";
  }
  if (
    input.prevVisibleVersion !== undefined &&
    input.prevVisibleVersion === input.lastVersion
  ) {
    return "apply";
  }
  return "request_snapshot";
}

function randomId(prefix: string): string {
  return `${prefix}-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`;
}

export default function PulseTestHarnessClient() {
  const initialParams = useMemo(() => {
    if (typeof window === "undefined") {
      return {
        targetUrl: "http://127.0.0.1:4100",
        socketPath: "/api/pulse/socket",
        quizId: "A",
        actor: "P1",
        token: "",
        autoJoin: false,
      };
    }
    const params = new URLSearchParams(window.location.search);
    return {
      targetUrl: params.get("targetUrl") ?? "http://127.0.0.1:4100",
      socketPath: params.get("socketPath") ?? "/api/pulse/socket",
      quizId: params.get("quizId") ?? "A",
      actor: params.get("actor") ?? "P1",
      token: params.get("token") ?? "",
      autoJoin: params.get("autoJoin") === "1",
    };
  }, []);

  const [targetUrl, setTargetUrl] = useState(initialParams.targetUrl);
  const [socketPath, setSocketPath] = useState(initialParams.socketPath);
  const [quizId, setQuizId] = useState(initialParams.quizId);
  const [actor, setActor] = useState(initialParams.actor);
  const [token, setToken] = useState(initialParams.token);
  const [deltaInput, setDeltaInput] = useState(1);
  const [idempotencyKeyInput, setIdempotencyKeyInput] = useState("k1");
  const [requestIdInput, setRequestIdInput] = useState("r1");

  const [state, setState] = useState<HarnessState>({
    connected: false,
    joined: false,
    quizId: initialParams.quizId,
    actor: initialParams.actor,
    role: null,
    lastVersion: 0,
    quizStatus: null,
    counter: 0,
    question: null,
    aggregates: null,
    participants: null,
    qaEntries: null,
    selfState: null,
    accessEnded: false,
    accessEndedMessage: null,
    lastError: null,
    ackCount: 0,
    replayedAckCount: 0,
    snapshotCount: 0,
    snapshotRequestCount: 0,
    duplicateEventsIgnored: 0,
    gapDetections: 0,
    lastCommand: null,
    packets: [],
  });

  const stateRef = useRef(state);
  useLayoutEffect(() => {
    stateRef.current = state;
  }, [state]);

  const socketRef = useRef<Socket | null>(null);
  const seqRef = useRef(0);

  const pushPacket = useCallback((eventName: string, payload: unknown) => {
    seqRef.current += 1;
    const entry: PacketEntry = {
      seq: seqRef.current,
      receivedAt: new Date().toISOString(),
      eventName,
      payload,
    };
    setState((prev) => ({
      ...prev,
      packets: [...prev.packets.slice(-199), entry],
    }));
  }, []);

  const requestSnapshot = useCallback(() => {
    const socket = socketRef.current;
    if (!socket || !socket.connected) return;
    setState((prev) => ({
      ...prev,
      snapshotRequestCount: prev.snapshotRequestCount + 1,
    }));
    socket.emit("pulse.snapshot.request", {
      type: "pulse.snapshot.request",
      quizId,
      requestId: randomId("r-snap"),
      lastSeenVersion: stateRef.current.lastVersion,
    });
  }, [quizId]);

  const applySnapshot = useCallback((snap: PulseSnapshot) => {
    const snapState = (snap.state ?? {}) as Record<string, unknown>;
    setState((prev) => ({
      ...prev,
      joined: true,
      lastVersion: snap.version,
      quizStatus: snap.quiz.status,
      counter:
        typeof snapState.counter === "number"
          ? snapState.counter
          : prev.counter,
      question: snapState.question ?? null,
      aggregates: snapState.aggregates ?? null,
      participants: Array.isArray(snapState.participants)
        ? snapState.participants
        : null,
      qaEntries: Array.isArray(snapState.qaEntries)
        ? snapState.qaEntries
        : null,
      selfState: snapState.selfState ?? null,
      snapshotCount: prev.snapshotCount + 1,
      lastError: null,
    }));
  }, []);

  const connectAndJoin = useCallback(() => {
    if (socketRef.current) {
      socketRef.current.disconnect();
      socketRef.current = null;
    }

    const authPayload: Record<string, unknown> = {
      quizId,
      actorId: actor,
    };
    if (token) {
      authPayload.guestToken = token;
    }

    const socket = io(targetUrl, {
      path: socketPath,
      transports: ["websocket"],
      reconnection: false,
      auth: authPayload,
    });
    socketRef.current = socket;

    socket.on("connect", () => {
      setState((prev) => ({
        ...prev,
        connected: true,
        accessEnded: false,
        accessEndedMessage: null,
        lastError: null,
      }));
      socket.emit("pulse.join", {
        type: "pulse.join",
        quizId,
        requestId: randomId("r-join"),
        lastSeenVersion: stateRef.current.lastVersion,
      });
    });

    socket.on("connect_error", (err: Error & { data?: unknown }) => {
      pushPacket("connect_error", {
        message: err.message,
        data: err.data ?? null,
      });
      setState((prev) => ({
        ...prev,
        connected: false,
        joined: false,
        lastError: err.message,
      }));
    });

    socket.on("disconnect", (reason: string) => {
      pushPacket("disconnect", { reason });
      setState((prev) => ({
        ...prev,
        connected: false,
        joined: false,
      }));
    });

    socket.on("pulse.ack", (ack: PulseAck) => {
      pushPacket("pulse.ack", ack);
      setState((prev) => {
        const nextRole =
          ack.ok &&
          ack.result &&
          typeof (ack.result as { role?: unknown }).role === "string"
            ? ((ack.result as { role: string }).role as string)
            : prev.role;
        return {
          ...prev,
          role: nextRole,
          ackCount: prev.ackCount + 1,
          replayedAckCount: prev.replayedAckCount + (ack.replayed ? 1 : 0),
          lastError: ack.ok ? prev.lastError : ack.error.code,
        };
      });
    });

    socket.on("pulse.snapshot", (snap: PulseSnapshot) => {
      pushPacket("pulse.snapshot", snap);
      applySnapshot(snap);
    });

    socket.on("snapshot.required", (req: PulseSnapshotRequired) => {
      pushPacket("snapshot.required", req);
      requestSnapshot();
    });

    socket.on("pulse.event", (evt: PulseIncrementalEvent) => {
      pushPacket("pulse.event", evt);
      const decision = evaluateContinuity({
        lastVersion: stateRef.current.lastVersion,
        incomingVersion: evt.version,
        prevVisibleVersion: evt.prevVisibleVersion,
      });

      if (decision === "ignore_duplicate") {
        setState((prev) => ({
          ...prev,
          duplicateEventsIgnored: prev.duplicateEventsIgnored + 1,
        }));
        return;
      }

      if (decision === "request_snapshot") {
        setState((prev) => ({
          ...prev,
          gapDetections: prev.gapDetections + 1,
        }));
        requestSnapshot();
        return;
      }

      const payload = (evt.payload ?? {}) as Record<string, unknown>;
      setState((prev) => ({
        ...prev,
        lastVersion: evt.version,
        quizStatus:
          evt.type === "quiz.state.changed" &&
          typeof payload.status === "string"
            ? payload.status
            : prev.quizStatus,
        counter:
          evt.type === "counter.incremented" &&
          typeof payload.value === "number"
            ? payload.value
            : typeof payload.counter === "number"
              ? payload.counter
              : prev.counter,
      }));
    });

    socket.on(
      "pulse.access.ended",
      (msg: { type: string; quizId?: string; message?: string }) => {
        pushPacket("pulse.access.ended", msg);
        setState((prev) => ({
          ...prev,
          accessEnded: true,
          accessEndedMessage: msg.message ?? "Access ended.",
          joined: false,
        }));
      },
    );
  }, [
    actor,
    applySnapshot,
    pushPacket,
    quizId,
    requestSnapshot,
    socketPath,
    targetUrl,
    token,
  ]);

  const disconnect = useCallback(() => {
    if (socketRef.current) {
      socketRef.current.disconnect();
      socketRef.current = null;
    }
  }, []);

  const sendCommand = useCallback(
    (opts?: {
      requestId?: string;
      idempotencyKey?: string;
      delta?: number;
    }) => {
      const socket = socketRef.current;
      if (!socket || !socket.connected) return;
      const requestId = opts?.requestId ?? requestIdInput;
      const idempotencyKey = opts?.idempotencyKey ?? idempotencyKeyInput;
      const delta = opts?.delta ?? deltaInput;

      const msg = {
        type: "pulse.command" as const,
        quizId,
        requestId,
        idempotencyKey,
        command: "counter.increment",
        payload: { delta },
      };
      setState((prev) => ({
        ...prev,
        lastCommand: {
          requestId,
          idempotencyKey,
          command: "counter.increment",
          payload: { delta },
        },
      }));
      socket.emit("pulse.command", msg);
    },
    [deltaInput, idempotencyKeyInput, quizId, requestIdInput],
  );

  const retryLastCommand = useCallback(
    (newRequestId?: string) => {
      const last = stateRef.current.lastCommand;
      if (!last) return;
      sendCommand({
        requestId: newRequestId ?? randomId("r-retry"),
        idempotencyKey: last.idempotencyKey,
        delta: last.payload.delta,
      });
    },
    [sendCommand],
  );

  useEffect(() => {
    window.__pulseHarness = {
      getState: () => stateRef.current,
      getPackets: () => stateRef.current.packets,
      connectAndJoin,
      disconnect,
      reconnect: connectAndJoin,
      sendCommand,
      retryLastCommand,
      requestSnapshot,
    };
  }, [
    connectAndJoin,
    disconnect,
    requestSnapshot,
    retryLastCommand,
    sendCommand,
  ]);

  useEffect(() => {
    if (initialParams.autoJoin) {
      connectAndJoin();
    }
    return () => {
      if (socketRef.current) {
        socketRef.current.disconnect();
        socketRef.current = null;
      }
    };
  }, [connectAndJoin, initialParams.autoJoin]);

  return (
    <main
      style={{
        padding: "1.5rem",
        fontFamily: "system-ui, sans-serif",
        maxWidth: 960,
        margin: "0 auto",
      }}
    >
      <h1>Pulse Realtime Test Harness (Non-Production)</h1>
      <p style={{ color: "#666", fontSize: 14 }}>
        Configurable browser client for Phase 4 transport and state
        synchronization verification.
      </p>

      <section
        style={{
          display: "grid",
          gridTemplateColumns: "repeat(3, 1fr)",
          gap: 12,
          marginBottom: 16,
        }}
      >
        <label>
          Target Socket URL
          <input
            data-testid="input-target-url"
            value={targetUrl}
            onChange={(e) => setTargetUrl(e.target.value)}
            style={{ width: "100%", padding: 6 }}
          />
        </label>
        <label>
          Socket Path
          <input
            data-testid="input-socket-path"
            value={socketPath}
            onChange={(e) => setSocketPath(e.target.value)}
            style={{ width: "100%", padding: 6 }}
          />
        </label>
        <label>
          Quiz ID
          <input
            data-testid="input-quiz-id"
            value={quizId}
            onChange={(e) => setQuizId(e.target.value)}
            style={{ width: "100%", padding: 6 }}
          />
        </label>
        <label>
          Actor Fixture ID
          <input
            data-testid="input-actor"
            value={actor}
            onChange={(e) => setActor(e.target.value)}
            style={{ width: "100%", padding: 6 }}
          />
        </label>
        <label>
          Guest / Auth Token
          <input
            data-testid="input-token"
            type="password"
            value={token}
            onChange={(e) => setToken(e.target.value)}
            style={{ width: "100%", padding: 6 }}
          />
        </label>
        <div style={{ display: "flex", gap: 8, alignItems: "flex-end" }}>
          <button data-testid="btn-connect" onClick={connectAndJoin}>
            Connect &amp; Join
          </button>
          <button data-testid="btn-disconnect" onClick={disconnect}>
            Disconnect
          </button>
          <button data-testid="btn-snapshot" onClick={requestSnapshot}>
            Snapshot
          </button>
        </div>
      </section>

      <section
        style={{
          display: "flex",
          gap: 12,
          alignItems: "flex-end",
          marginBottom: 16,
        }}
      >
        <label>
          Request ID
          <input
            data-testid="input-request-id"
            value={requestIdInput}
            onChange={(e) => setRequestIdInput(e.target.value)}
            style={{ width: 120, padding: 6, display: "block" }}
          />
        </label>
        <label>
          Idempotency Key
          <input
            data-testid="input-idempotency-key"
            value={idempotencyKeyInput}
            onChange={(e) => setIdempotencyKeyInput(e.target.value)}
            style={{ width: 120, padding: 6, display: "block" }}
          />
        </label>
        <label>
          Delta
          <input
            data-testid="input-delta"
            type="number"
            value={deltaInput}
            onChange={(e) => setDeltaInput(Number(e.target.value) || 1)}
            style={{ width: 80, padding: 6, display: "block" }}
          />
        </label>
        <button data-testid="btn-send-command" onClick={() => sendCommand()}>
          Send Counter Command
        </button>
        <button
          data-testid="btn-retry-command"
          onClick={() => retryLastCommand()}
        >
          Retry Last Command
        </button>
      </section>

      <section
        style={{
          display: "grid",
          gridTemplateColumns: "repeat(4, 1fr)",
          gap: 12,
          padding: 12,
          border: "1px solid #ddd",
          borderRadius: 6,
          marginBottom: 16,
        }}
      >
        <div>
          <strong>Connected:</strong>{" "}
          <span data-testid="status-connected">{String(state.connected)}</span>
        </div>
        <div>
          <strong>Joined:</strong>{" "}
          <span data-testid="status-joined">{String(state.joined)}</span>
        </div>
        <div>
          <strong>Role:</strong>{" "}
          <span data-testid="status-role">{state.role ?? "none"}</span>
        </div>
        <div>
          <strong>Quiz Status:</strong>{" "}
          <span data-testid="status-quiz">{state.quizStatus ?? "none"}</span>
        </div>
        <div>
          <strong>Version:</strong>{" "}
          <span data-testid="state-version">{state.lastVersion}</span>
        </div>
        <div>
          <strong>Counter:</strong>{" "}
          <span data-testid="state-counter">{state.counter}</span>
        </div>
        <div>
          <strong>Acks (Replayed):</strong>{" "}
          <span data-testid="state-acks">
            {state.ackCount} ({state.replayedAckCount})
          </span>
        </div>
        <div>
          <strong>Access Ended:</strong>{" "}
          <span data-testid="status-access-ended">
            {String(state.accessEnded)}
          </span>
        </div>
        <div>
          <strong>Last Error:</strong>{" "}
          <span data-testid="status-last-error">
            {state.lastError ?? "none"}
          </span>
        </div>
        <div>
          <strong>Snapshots:</strong>{" "}
          <span data-testid="state-snapshots">{state.snapshotCount}</span>
        </div>
        <div>
          <strong>Dupes Ignored:</strong>{" "}
          <span data-testid="state-dupes">{state.duplicateEventsIgnored}</span>
        </div>
        <div>
          <strong>Gap Recoveries:</strong>{" "}
          <span data-testid="state-gaps">{state.gapDetections}</span>
        </div>
      </section>

      <section
        style={{ display: "grid", gridTemplateColumns: "1fr 1fr", gap: 16 }}
      >
        <div>
          <h2>Projected State (UI)</h2>
          <pre
            data-testid="projected-state-json"
            style={{
              background: "#f7f7f7",
              padding: 12,
              borderRadius: 6,
              overflow: "auto",
              maxHeight: 320,
              fontSize: 12,
            }}
          >
            {JSON.stringify(
              {
                question: state.question,
                aggregates: state.aggregates,
                participants: state.participants,
                qaEntries: state.qaEntries,
                selfState: state.selfState,
              },
              null,
              2,
            )}
          </pre>
        </div>
        <div>
          <h2>Packet Log ({state.packets.length})</h2>
          <pre
            data-testid="packet-log-json"
            style={{
              background: "#f7f7f7",
              padding: 12,
              borderRadius: 6,
              overflow: "auto",
              maxHeight: 320,
              fontSize: 12,
            }}
          >
            {JSON.stringify(redactPacket(state.packets.slice(-25)), null, 2)}
          </pre>
        </div>
      </section>
    </main>
  );
}
