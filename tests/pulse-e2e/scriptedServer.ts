import "./envShim";
import { createHmac, timingSafeEqual } from "node:crypto";
import {
  createServer,
  type IncomingMessage,
  type ServerResponse,
} from "node:http";
import type { AddressInfo } from "node:net";
import { createClient as createRedisClient } from "redis";

import type {
  PulseMembershipResolver,
  PulseSocketIdentityResolver,
} from "@/lib/pulse/realtime/auth";
import {
  PULSE_TEST_ACTORS,
  PULSE_TEST_QUIZ_A,
  PULSE_TEST_QUIZ_B,
} from "@/lib/pulse/realtime/fixtures";
import {
  createRedisIdempotencyStore,
  type PulseIdempotencyRecord,
  type PulseIdempotencyStore,
} from "@/lib/pulse/realtime/idempotencyStore";
import type { PulseViewer } from "@/lib/pulse/realtime/permissions";
import type {
  PulseSourceEvent,
  PulseSourceQuizState,
} from "@/lib/pulse/realtime/projector";
import {
  makePulseRealtimeError,
  type PulseVerifiedActor,
} from "@/lib/pulse/realtime/protocol";
import {
  attachPulseSocketServer,
  type PulseSocketServerHandle,
} from "@/lib/pulse/realtime/socketServer";
import { createTestCounterService } from "@/lib/pulse/realtime/testCounter";

export const SCRIPTED_GUEST_SECRET =
  "scripted-pulse-test-guest-secret-32-chars";

function createInMemoryIdempotencyStore(): PulseIdempotencyStore {
  const records = new Map<string, PulseIdempotencyRecord>();

  return {
    async reserveOrGet({
      key,
      payloadHash,
      ownerToken,
      nowMs,
      leaseExpiresAt,
    }) {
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
      if (existing.payloadHash !== payloadHash) {
        return { state: "conflict" };
      }
      if (existing.status === "completed")
        return { state: "completed", record: existing };
      if (existing.status === "failed")
        return { state: "failed", record: existing };
      if (existing.status === "uncertain")
        return { state: "uncertain", record: existing };
      if (existing.leaseExpiresAt <= nowMs) {
        return { state: "pending_expired", record: existing };
      }
      return { state: "pending", record: existing };
    },
    async get(key) {
      return records.get(key) ?? null;
    },
    async complete({
      key,
      ownerToken,
      payloadHash,
      outcome,
      completedAt,
      allowReconcile,
    }) {
      const existing = records.get(key);
      if (!existing) return false;
      if (existing.payloadHash !== payloadHash) return false;
      if (
        existing.status === "pending" &&
        (existing.ownerToken === ownerToken || allowReconcile)
      ) {
        records.set(key, {
          status: "completed",
          payloadHash,
          outcome,
          completedAt,
        });
        return true;
      }
      if (existing.status === "uncertain" && allowReconcile) {
        records.set(key, {
          status: "completed",
          payloadHash,
          outcome,
          completedAt,
        });
        return true;
      }
      return false;
    },
    async fail({ key, ownerToken, payloadHash, error, completedAt }) {
      const existing = records.get(key);
      if (
        !existing ||
        existing.status !== "pending" ||
        existing.ownerToken !== ownerToken
      ) {
        return false;
      }
      records.set(key, { status: "failed", payloadHash, error, completedAt });
      return true;
    },
    async markUncertain({ key, ownerToken, payloadHash, updatedAt }) {
      const existing = records.get(key);
      if (
        !existing ||
        existing.status !== "pending" ||
        existing.ownerToken !== ownerToken
      ) {
        return false;
      }
      records.set(key, { status: "uncertain", payloadHash, updatedAt });
      return true;
    },
    async release({ key, ownerToken }) {
      const existing = records.get(key);
      if (
        !existing ||
        existing.status !== "pending" ||
        existing.ownerToken !== ownerToken
      ) {
        return false;
      }
      records.delete(key);
      return true;
    },
  };
}

function signGuestToken(quizId: string, participantId: string): string {
  const nowSec = Math.floor(Date.now() / 1000);
  const payload = {
    v: 1,
    kind: "guest",
    quizId,
    participantId,
    iat: nowSec,
    exp: nowSec + 8 * 60 * 60,
  };
  const encoded = Buffer.from(JSON.stringify(payload), "utf8").toString(
    "base64url",
  );
  const sig = createHmac("sha256", SCRIPTED_GUEST_SECRET)
    .update(encoded)
    .digest("base64url");
  return `${encoded}.${sig}`;
}

function verifyGuestToken(
  token: string,
  expectedQuizId: string,
): { ok: true; quizId: string; participantId: string } | { ok: false } {
  const parts = token.split(".");
  if (parts.length !== 2 || !parts[0] || !parts[1]) return { ok: false };
  const [encoded, suppliedSig] = parts;
  const expectedSig = createHmac("sha256", SCRIPTED_GUEST_SECRET)
    .update(encoded)
    .digest();
  let actualSig: Buffer;
  try {
    actualSig = Buffer.from(suppliedSig, "base64url");
  } catch {
    return { ok: false };
  }
  if (
    expectedSig.length !== actualSig.length ||
    !timingSafeEqual(expectedSig, actualSig)
  ) {
    return { ok: false };
  }
  try {
    const parsed = JSON.parse(
      Buffer.from(encoded, "base64url").toString("utf8"),
    ) as {
      kind?: string;
      quizId?: string;
      participantId?: string;
      exp?: number;
    };
    if (
      parsed.kind !== "guest" ||
      parsed.quizId !== expectedQuizId ||
      typeof parsed.participantId !== "string" ||
      typeof parsed.exp !== "number" ||
      parsed.exp < Math.floor(Date.now() / 1000)
    ) {
      return { ok: false };
    }
    return {
      ok: true,
      quizId: parsed.quizId,
      participantId: parsed.participantId,
    };
  } catch {
    return { ok: false };
  }
}

export type ScriptedFaultConfig = {
  delaySnapshotMs: number;
  skipNextBroadcast: boolean;
  duplicateNextBroadcast: boolean;
  dropNextAck: boolean;
  intentionalCrossRoomLeak: boolean;
  intentionalStaleState: boolean;
};

export type ScriptedServerOptions = {
  port?: number;
  host?: string;
  path?: string;
  redisUrl?: string;
};

function createSeededQuizzes(): Map<string, PulseSourceQuizState> {
  const quizzes = new Map<string, PulseSourceQuizState>();
  quizzes.set(PULSE_TEST_QUIZ_A, {
    quizId: PULSE_TEST_QUIZ_A,
    version: 10,
    serverTime: "2026-12-22T10:00:00Z",
    status: "live",
    counter: 0,
    activeSlideId: "q1",
    showParticipantScore: true,
    question: {
      slideId: "q1",
      prompt: "Capital of Assam?",
      options: ["Dispur", "Guwahati"],
      correctOptions: [0],
      answerRevealed: false,
    },
    aggregates: {
      participantCount: 2,
      optionCounts: { "0": 1, "1": 1 },
    },
    participants: [
      {
        participantId: "part-1",
        actorId: "P1",
        displayName: "Participant P1",
        email: "p1@iitg.ac.in",
        registrationResponses: { secret: "P1-REG-PRIVATE" },
        removed: false,
        blocked: false,
        score: 100,
        selectedOptions: [0],
      },
      {
        participantId: "part-2",
        actorId: "P2",
        displayName: "Guest P2",
        email: "p2@iitg.ac.in",
        registrationResponses: { secret: "P2-REG-PRIVATE" },
        removed: false,
        blocked: false,
        score: 0,
        selectedOptions: [1],
      },
    ],
    qaEntries: [
      {
        entryId: "qa-1",
        text: "Will there be a break?",
        anonymous: true,
        authorId: "P1",
        authorDisplayName: "SecretAnonP1",
        authorEmail: "anon.p1@iitg.ac.in",
        upvotes: 2,
      },
    ],
    internal: { serverSecret: "NEVER_LEAK_A" },
  });

  quizzes.set(PULSE_TEST_QUIZ_B, {
    quizId: PULSE_TEST_QUIZ_B,
    version: 1,
    serverTime: "2026-12-22T10:00:00Z",
    status: "lobby",
    counter: 0,
    activeSlideId: "qb1",
    question: {
      slideId: "qb1",
      prompt: "Quiz B Question?",
      options: ["Alpha", "Beta"],
      correctOptions: [1],
      answerRevealed: false,
    },
    aggregates: { participantCount: 1 },
    participants: [
      {
        participantId: "part-b1",
        actorId: "B1",
        displayName: "Participant B1",
        email: "b1@iitg.ac.in",
        registrationResponses: { secret: "B1-REG-PRIVATE" },
        removed: false,
        blocked: false,
        score: 50,
        selectedOptions: [1],
      },
    ],
    internal: { serverSecret: "NEVER_LEAK_B" },
  });

  return quizzes;
}

function buildStandaloneHarnessHtml(): string {
  return `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8" />
  <title>Pulse Scripted Test Harness</title>
  <style>
    body { font-family: system-ui, sans-serif; max-width: 960px; margin: 24px auto; padding: 0 16px; }
    .grid { display: grid; grid-template-columns: repeat(4, 1fr); gap: 8px; margin: 12px 0; }
    pre { background: #f6f6f6; padding: 10px; border-radius: 6px; max-height: 280px; overflow: auto; font-size: 12px; }
  </style>
</head>
<body>
  <h1>Pulse Scripted Test Harness</h1>
  <div class="grid">
    <div>Connected: <span data-testid="status-connected">false</span></div>
    <div>Joined: <span data-testid="status-joined">false</span></div>
    <div>Role: <span data-testid="status-role">none</span></div>
    <div>Quiz Status: <span data-testid="status-quiz">none</span></div>
    <div>Version: <span data-testid="state-version">0</span></div>
    <div>Counter: <span data-testid="state-counter">0</span></div>
    <div>Acks (Replayed): <span data-testid="state-acks">0 (0)</span></div>
    <div>Access Ended: <span data-testid="status-access-ended">false</span></div>
    <div>Last Error: <span data-testid="status-last-error">none</span></div>
    <div>Snapshots: <span data-testid="state-snapshots">0</span></div>
    <div>Dupes Ignored: <span data-testid="state-dupes">0</span></div>
    <div>Gap Recoveries: <span data-testid="state-gaps">0</span></div>
  </div>
  <div>
    <button data-testid="btn-connect">Connect</button>
    <button data-testid="btn-disconnect">Disconnect</button>
    <button data-testid="btn-snapshot">Snapshot</button>
    <button data-testid="btn-send-command">Send Command</button>
    <button data-testid="btn-retry-command">Retry Last Command</button>
  </div>
  <h3>Projected State</h3>
  <pre data-testid="projected-state-json">{}</pre>
  <h3>Packets</h3>
  <pre data-testid="packet-log-json">[]</pre>
  <script src="/api/pulse/socket/socket.io.js"></script>
  <script>
    (function () {
      const params = new URLSearchParams(window.location.search);
      const targetUrl = params.get("targetUrl") || window.location.origin;
      const socketPath = params.get("socketPath") || "/api/pulse/socket";
      const quizId = params.get("quizId") || "A";
      const actor = params.get("actor") || "P1";
      const token = params.get("token") || "";
      const autoJoin = params.get("autoJoin") === "1";

      let socket = null;
      let seq = 0;
      const state = {
        connected: false,
        joined: false,
        quizId,
        actor,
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
      };

      function randomId(prefix) {
        return prefix + "-" + Date.now().toString(36) + "-" + Math.random().toString(36).slice(2, 8);
      }

      function render() {
        document.querySelector('[data-testid="status-connected"]').textContent = String(state.connected);
        document.querySelector('[data-testid="status-joined"]').textContent = String(state.joined);
        document.querySelector('[data-testid="status-role"]').textContent = state.role || "none";
        document.querySelector('[data-testid="status-quiz"]').textContent = state.quizStatus || "none";
        document.querySelector('[data-testid="state-version"]').textContent = String(state.lastVersion);
        document.querySelector('[data-testid="state-counter"]').textContent = String(state.counter);
        document.querySelector('[data-testid="state-acks"]').textContent = state.ackCount + " (" + state.replayedAckCount + ")";
        document.querySelector('[data-testid="status-access-ended"]').textContent = String(state.accessEnded);
        document.querySelector('[data-testid="status-last-error"]').textContent = state.lastError || "none";
        document.querySelector('[data-testid="state-snapshots"]').textContent = String(state.snapshotCount);
        document.querySelector('[data-testid="state-dupes"]').textContent = String(state.duplicateEventsIgnored);
        document.querySelector('[data-testid="state-gaps"]').textContent = String(state.gapDetections);
        document.querySelector('[data-testid="projected-state-json"]').textContent = JSON.stringify({
          question: state.question,
          aggregates: state.aggregates,
          participants: state.participants,
          qaEntries: state.qaEntries,
          selfState: state.selfState,
        }, null, 2);
        document.querySelector('[data-testid="packet-log-json"]').textContent = JSON.stringify(state.packets.slice(-25), null, 2);
      }

      function pushPacket(eventName, payload) {
        seq += 1;
        state.packets.push({ seq, receivedAt: new Date().toISOString(), eventName, payload });
        if (state.packets.length > 200) state.packets.shift();
        render();
      }

      function requestSnapshot() {
        if (!socket || !socket.connected) return;
        state.snapshotRequestCount += 1;
        socket.emit("pulse.snapshot.request", {
          type: "pulse.snapshot.request",
          quizId,
          requestId: randomId("r-snap"),
          lastSeenVersion: state.lastVersion,
        });
      }

      function connectAndJoin() {
        if (socket) {
          socket.disconnect();
          socket = null;
        }
        const auth = { quizId, actorId: actor };
        if (token) auth.guestToken = token;
        socket = window.io(targetUrl, {
          path: socketPath,
          transports: ["websocket"],
          reconnection: false,
          auth,
        });

        socket.on("connect", () => {
          state.connected = true;
          state.accessEnded = false;
          state.accessEndedMessage = null;
          state.lastError = null;
          render();
          socket.emit("pulse.join", {
            type: "pulse.join",
            quizId,
            requestId: randomId("r-join"),
            lastSeenVersion: state.lastVersion,
          });
        });

        socket.on("connect_error", (err) => {
          pushPacket("connect_error", { message: err.message, data: err.data || null });
          state.connected = false;
          state.joined = false;
          state.lastError = err.message;
          render();
        });

        socket.on("disconnect", (reason) => {
          pushPacket("disconnect", { reason });
          state.connected = false;
          state.joined = false;
          render();
        });

        socket.on("pulse.ack", (ack) => {
          pushPacket("pulse.ack", ack);
          state.ackCount += 1;
          if (ack.replayed) state.replayedAckCount += 1;
          if (ack.ok && ack.result && typeof ack.result.role === "string") {
            state.role = ack.result.role;
          } else if (!ack.ok && ack.error) {
            state.lastError = ack.error.code;
          }
          render();
        });

        socket.on("pulse.snapshot", (snap) => {
          pushPacket("pulse.snapshot", snap);
          const s = snap.state || {};
          state.joined = true;
          state.lastVersion = snap.version;
          state.quizStatus = snap.quiz.status;
          if (typeof s.counter === "number") state.counter = s.counter;
          state.question = s.question || null;
          state.aggregates = s.aggregates || null;
          state.participants = Array.isArray(s.participants) ? s.participants : null;
          state.qaEntries = Array.isArray(s.qaEntries) ? s.qaEntries : null;
          state.selfState = s.selfState || null;
          state.snapshotCount += 1;
          state.lastError = null;
          render();
        });

        socket.on("snapshot.required", (req) => {
          pushPacket("snapshot.required", req);
          requestSnapshot();
        });

        socket.on("pulse.event", (evt) => {
          pushPacket("pulse.event", evt);
          if (evt.version <= state.lastVersion) {
            state.duplicateEventsIgnored += 1;
            render();
            return;
          }
          const contiguous = evt.version === state.lastVersion + 1;
          const safeFilteredCatchUp =
            evt.prevVisibleVersion !== undefined && evt.prevVisibleVersion === state.lastVersion;
          if (!contiguous && !safeFilteredCatchUp) {
            state.gapDetections += 1;
            render();
            requestSnapshot();
            return;
          }
          state.lastVersion = evt.version;
          const p = evt.payload || {};
          if (evt.type === "quiz.state.changed" && typeof p.status === "string") {
            state.quizStatus = p.status;
          }
          if (evt.type === "counter.incremented" && typeof p.value === "number") {
            state.counter = p.value;
          } else if (typeof p.counter === "number") {
            state.counter = p.counter;
          }
          render();
        });

        socket.on("pulse.access.ended", (msg) => {
          pushPacket("pulse.access.ended", msg);
          state.accessEnded = true;
          state.accessEndedMessage = msg.message || "Access ended.";
          state.joined = false;
          render();
        });
      }

      function disconnect() {
        if (socket) {
          socket.disconnect();
          socket = null;
        }
      }

      function sendCommand(opts) {
        if (!socket || !socket.connected) return;
        const o = opts || {};
        const requestId = o.requestId || randomId("r-cmd");
        const idempotencyKey = o.idempotencyKey || randomId("k-cmd");
        const delta = typeof o.delta === "number" ? o.delta : 1;
        state.lastCommand = { requestId, idempotencyKey, command: "counter.increment", payload: { delta } };
        socket.emit("pulse.command", {
          type: "pulse.command",
          quizId,
          requestId,
          idempotencyKey,
          command: "counter.increment",
          payload: { delta },
        });
      }

      function retryLastCommand(newRequestId) {
        if (!state.lastCommand) return;
        sendCommand({
          requestId: newRequestId || randomId("r-retry"),
          idempotencyKey: state.lastCommand.idempotencyKey,
          delta: state.lastCommand.payload.delta,
        });
      }

      window.__pulseHarness = {
        getState: () => state,
        getPackets: () => state.packets,
        connectAndJoin,
        disconnect,
        reconnect: connectAndJoin,
        sendCommand,
        retryLastCommand,
        requestSnapshot,
      };

      document.querySelector('[data-testid="btn-connect"]').addEventListener("click", connectAndJoin);
      document.querySelector('[data-testid="btn-disconnect"]').addEventListener("click", disconnect);
      document.querySelector('[data-testid="btn-snapshot"]').addEventListener("click", requestSnapshot);
      document.querySelector('[data-testid="btn-send-command"]').addEventListener("click", () => sendCommand());
      document.querySelector('[data-testid="btn-retry-command"]').addEventListener("click", () => retryLastCommand());

      if (autoJoin) connectAndJoin();
    })();
  </script>
</body>
</html>`;
}

async function readJsonBody(
  req: IncomingMessage,
): Promise<Record<string, unknown>> {
  const chunks: Buffer[] = [];
  for await (const chunk of req) {
    chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
  }
  const text = Buffer.concat(chunks).toString("utf8").trim();
  if (!text) return {};
  return JSON.parse(text) as Record<string, unknown>;
}

function sendJson(res: ServerResponse, status: number, body: unknown) {
  res.writeHead(status, { "content-type": "application/json; charset=utf-8" });
  res.end(JSON.stringify(body));
}

export type ScriptedPulseServer = {
  url: string;
  socketPath: string;
  handle: PulseSocketServerHandle;
  createGuestToken: (quizId: string, participantId: string) => string;
  getState: (quizId: string) => PulseSourceQuizState | undefined;
  getMutationCount: () => number;
  getRedisLatencyMs: () => Promise<number | null>;
  reset: () => void;
  close: () => Promise<void>;
};

export async function startScriptedPulseServer(
  options: ScriptedServerOptions = {},
): Promise<ScriptedPulseServer> {
  const socketPath = options.path ?? "/api/pulse/socket";
  let quizzes = createSeededQuizzes();
  const revokedActors = new Set<string>();
  let faults: ScriptedFaultConfig = {
    delaySnapshotMs: 0,
    skipNextBroadcast: false,
    duplicateNextBroadcast: false,
    dropNextAck: false,
    intentionalCrossRoomLeak: false,
    intentionalStaleState: false,
  };

  let redisClient: {
    ping: () => Promise<string>;
    quit: () => Promise<void>;
  } | null = null;
  let idempotencyStore: PulseIdempotencyStore =
    createInMemoryIdempotencyStore();

  if (options.redisUrl) {
    try {
      const client = createRedisClient({ url: options.redisUrl });
      await client.connect();
      await client.ping();
      redisClient = client as unknown as {
        ping: () => Promise<string>;
        quit: () => Promise<void>;
      };
      idempotencyStore = createRedisIdempotencyStore({ client });
    } catch {
      redisClient = null;
    }
  }

  let serverHandle: PulseSocketServerHandle | null = null;

  let broadcastFault: "skip" | "duplicate" | undefined;

  const makeCounterService = () =>
    createTestCounterService({
      store: idempotencyStore,
      initialVersion: 10,
      keyPrefix: `pulse:scripted:${Date.now()}`,
      async authorize({ quizId, actor }) {
        if (revokedActors.has(`${quizId}:${actor.id}`)) {
          return {
            ok: false,
            error: makePulseRealtimeError(
              "PULSE_NOT_AUTHORIZED",
              "Access revoked.",
            ),
          };
        }
        if (actor.kind !== "host") {
          return {
            ok: false,
            error: makePulseRealtimeError(
              "PULSE_NOT_HOST",
              "Only hosts can run counter.increment.",
            ),
          };
        }
        return { ok: true };
      },
      broadcast(event) {
        const quiz = quizzes.get(event.quizId);
        if (quiz) {
          quiz.version = event.version;
          quiz.counter = event.payload.value;
          quiz.serverTime = event.serverTime;
        }

        const sourceEvent: PulseSourceEvent = {
          eventId: event.eventId,
          quizId: event.quizId,
          version: event.version,
          type: event.type,
          serverTime: event.serverTime,
          audience: "base",
          payload: event.payload,
        };

        // Inject packet loss or duplication after projection so the server
        // advances its stream once while the client sees zero or two copies.
        if (faults.skipNextBroadcast) {
          faults.skipNextBroadcast = false;
          broadcastFault = "skip";
        } else if (faults.duplicateNextBroadcast) {
          faults.duplicateNextBroadcast = false;
          broadcastFault = "duplicate";
        }
        try {
          serverHandle?.deliverEvent(sourceEvent);
        } finally {
          broadcastFault = undefined;
        }

        if (
          faults.intentionalCrossRoomLeak &&
          event.quizId === PULSE_TEST_QUIZ_A
        ) {
          for (const socket of serverHandle?.io.sockets.sockets.values() ??
            []) {
            if (
              (socket.data as { quizId?: string }).quizId === PULSE_TEST_QUIZ_B
            ) {
              socket.emit("pulse.event", sourceEvent);
            }
          }
        }
      },
    });

  let counterService = makeCounterService();

  const identityResolver: PulseSocketIdentityResolver = {
    async resolveIdentity({ auth, quizId }) {
      const guestToken = auth.guestToken;
      if (typeof guestToken === "string" && guestToken.length > 0) {
        const verified = verifyGuestToken(
          guestToken,
          quizId ?? PULSE_TEST_QUIZ_A,
        );
        if (!verified.ok) {
          return {
            ok: false,
            error: makePulseRealtimeError(
              "PULSE_NOT_AUTHORIZED",
              "Invalid guest credential.",
            ),
          };
        }
        return {
          ok: true,
          identity: {
            kind: "guest",
            quizId: verified.quizId,
            participantId: verified.participantId,
            displayName: `Guest ${verified.participantId}`,
          },
        };
      }

      const actorId = typeof auth.actorId === "string" ? auth.actorId : "";
      if (actorId === "H") {
        return {
          ok: true,
          identity: {
            kind: "user",
            userId: "H",
            email: "host@iitg.ac.in",
            authProvider: "microsoft",
            access: "member",
            displayName: PULSE_TEST_ACTORS.H.displayName,
          },
        };
      }
      if (actorId === "P1") {
        return {
          ok: true,
          identity: {
            kind: "participant",
            iitgUserId: "P1",
            email: "p1@iitg.ac.in",
            displayName: PULSE_TEST_ACTORS.P1.displayName,
          },
        };
      }
      if (actorId === "P2") {
        return {
          ok: true,
          identity: {
            kind: "guest",
            quizId: quizId ?? PULSE_TEST_QUIZ_A,
            participantId: "P2",
            displayName: PULSE_TEST_ACTORS.P2.displayName,
          },
        };
      }
      if (actorId === "B1") {
        return {
          ok: true,
          identity: {
            kind: "participant",
            iitgUserId: "B1",
            email: "b1@iitg.ac.in",
            displayName: "Participant B1",
          },
        };
      }
      if (/^load-[a-zA-Z0-9_-]{1,64}$/.test(actorId)) {
        return {
          ok: true,
          identity: {
            kind: "participant",
            iitgUserId: actorId,
            email: `${actorId}@load.test`,
            displayName: actorId,
          },
        };
      }
      return {
        ok: false,
        error: makePulseRealtimeError(
          "PULSE_NOT_AUTHORIZED",
          "Unknown test actor.",
        ),
      };
    },
  };

  const membershipResolver: PulseMembershipResolver = {
    async resolveViewer({ quizId, identity, requestPresenterView }) {
      if (!quizzes.has(quizId)) {
        if (quizId.startsWith("load-room-")) {
          quizzes.set(quizId, {
            quizId,
            version: 10,
            serverTime: new Date().toISOString(),
            status: "live",
            counter: 0,
            aggregates: { participantCount: 0 },
          });
        } else {
          return {
            ok: false,
            error: makePulseRealtimeError(
              "PULSE_QUIZ_NOT_FOUND",
              "Quiz not found.",
            ),
          };
        }
      }

      const actorId =
        identity.kind === "user"
          ? identity.userId
          : identity.kind === "participant"
            ? identity.iitgUserId
            : identity.participantId;

      if (revokedActors.has(`${quizId}:${actorId}`)) {
        return {
          ok: false,
          error: makePulseRealtimeError(
            "PULSE_NOT_AUTHORIZED",
            "Access revoked.",
          ),
        };
      }

      if (identity.kind === "user" && identity.userId === "H") {
        const viewer: PulseViewer = {
          quizId,
          actor: PULSE_TEST_ACTORS.H,
          isPresenter: true,
          isPresenterView: requestPresenterView,
        };
        return { ok: true, viewer };
      }

      if (identity.kind === "guest") {
        if (identity.quizId !== quizId) {
          return {
            ok: false,
            error: makePulseRealtimeError(
              "PULSE_NOT_AUTHORIZED",
              "Guest credential is scoped to another quiz.",
            ),
          };
        }
        const actor: PulseVerifiedActor = {
          kind: "guest",
          id: identity.participantId,
          role: "guest",
          displayName: identity.displayName,
        };
        return { ok: true, viewer: { quizId, actor, isPresenter: false } };
      }

      if (actorId === "P1" && quizId !== PULSE_TEST_QUIZ_A) {
        return {
          ok: false,
          error: makePulseRealtimeError("PULSE_NOT_AUTHORIZED", "Wrong quiz."),
        };
      }
      if (actorId === "B1" && quizId !== PULSE_TEST_QUIZ_B) {
        return {
          ok: false,
          error: makePulseRealtimeError("PULSE_NOT_AUTHORIZED", "Wrong quiz."),
        };
      }

      const actor: PulseVerifiedActor = {
        kind: "participant",
        id: actorId,
        role: "participant",
        displayName: identity.displayName,
      };
      return { ok: true, viewer: { quizId, actor, isPresenter: false } };
    },
  };

  const httpServer = createServer(async (req, res) => {
    const reqUrl = new URL(req.url ?? "/", "http://127.0.0.1");

    if (req.method === "GET" && reqUrl.pathname === "/__test/health") {
      sendJson(res, 200, { ok: true, environment: "scripted" });
      return;
    }

    if (req.method === "GET" && reqUrl.pathname === "/harness") {
      res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
      res.end(buildStandaloneHarnessHtml());
      return;
    }

    if (req.method === "POST" && reqUrl.pathname === "/__test/reset") {
      quizzes = createSeededQuizzes();
      revokedActors.clear();
      faults = {
        delaySnapshotMs: 0,
        skipNextBroadcast: false,
        duplicateNextBroadcast: false,
        dropNextAck: false,
        intentionalCrossRoomLeak: false,
        intentionalStaleState: false,
      };
      counterService = makeCounterService();
      sendJson(res, 200, { ok: true });
      return;
    }

    if (req.method === "POST" && reqUrl.pathname === "/__test/faults") {
      const body = await readJsonBody(req);
      faults = { ...faults, ...(body as Partial<ScriptedFaultConfig>) };
      sendJson(res, 200, { ok: true, faults });
      return;
    }

    if (req.method === "POST" && reqUrl.pathname === "/__test/revoke") {
      const body = await readJsonBody(req);
      const quizId = String(body.quizId ?? PULSE_TEST_QUIZ_A);
      const actorKind =
        (body.actorKind as PulseVerifiedActor["kind"]) ?? "participant";
      const actorId = String(body.actorId ?? "P1");
      revokedActors.add(`${quizId}:${actorId}`);
      const revoked = await serverHandle!.revokeUserAccess(quizId, {
        kind: actorKind,
        id: actorId,
      });
      sendJson(res, 200, { ok: true, revoked });
      return;
    }

    if (req.method === "POST" && reqUrl.pathname === "/__test/emit-filtered") {
      const body = await readJsonBody(req);
      const quizId = String(body.quizId ?? PULSE_TEST_QUIZ_A);
      const quiz = quizzes.get(quizId);
      if (!quiz) {
        sendJson(res, 404, { ok: false, error: "Quiz not found" });
        return;
      }
      const prevVisibleVersion = quiz.version;
      const hostVersion = quiz.version + 1;
      const publicVersion = quiz.version + 2;
      quiz.version = publicVersion;
      const nextStatus =
        typeof body.status === "string" ? body.status : "paused";
      quiz.status = nextStatus as PulseSourceQuizState["status"];

      serverHandle!.deliverEvent({
        eventId: `e${hostVersion}-${quizId}`,
        quizId,
        version: hostVersion,
        type: "host.note.updated",
        serverTime: new Date().toISOString(),
        audience: "hosts",
        payload: { hostOnlySecret: "HOST_ONLY_V12" },
      });

      serverHandle!.deliverEvent({
        eventId: `e${publicVersion}-${quizId}`,
        quizId,
        version: publicVersion,
        prevVisibleVersion,
        type: "quiz.state.changed",
        serverTime: new Date().toISOString(),
        audience: "base",
        payload: { status: nextStatus },
      });

      sendJson(res, 200, {
        ok: true,
        hostVersion,
        publicVersion,
        prevVisibleVersion,
      });
      return;
    }

    if (req.method === "GET" && reqUrl.pathname === "/__test/state") {
      const quizId = reqUrl.searchParams.get("quizId") ?? PULSE_TEST_QUIZ_A;
      const quiz = quizzes.get(quizId);
      const mem = process.memoryUsage();
      const redisLatencyMs = await getRedisLatencyMs();
      sendJson(res, 200, {
        ok: true,
        environment: "scripted",
        quiz: quiz
          ? {
              quizId: quiz.quizId,
              version: quiz.version,
              counter: quiz.counter,
              status: quiz.status,
            }
          : null,
        mutationCount: counterService.getMutationCount(),
        connectedSockets: serverHandle?.io.sockets.sockets.size ?? 0,
        resources: {
          rssBytes: mem.rss,
          heapUsedBytes: mem.heapUsed,
          cpuUsage: process.cpuUsage(),
        },
        redisLatencyMs,
      });
      return;
    }

    res.writeHead(404);
    res.end("Not found");
  });

  serverHandle = attachPulseSocketServer(httpServer, {
    path: socketPath,
    corsOrigins: ["*"],
    identityResolver,
    membershipResolver,
    async loadQuizState(quizId) {
      if (faults.delaySnapshotMs > 0) {
        const delay = faults.delaySnapshotMs;
        faults.delaySnapshotMs = 0;
        await new Promise((r) => setTimeout(r, delay));
      }
      const quiz = quizzes.get(quizId);
      if (!quiz) return null;
      if (faults.intentionalStaleState) {
        return {
          ...quiz,
          version: Math.max(1, quiz.version - 1),
          counter: Math.max(0, (quiz.counter ?? 0) - 1),
        };
      }
      return quiz;
    },
    async handleCommand(raw, viewer) {
      return counterService.handleCommand(raw, viewer.actor);
    },
  });

  serverHandle.io.on("connection", (socket) => {
    const origEmit = socket.emit.bind(socket);
    socket.emit = ((event: string, ...args: unknown[]) => {
      if (
        event === "pulse.ack" &&
        faults.dropNextAck &&
        args[0] &&
        typeof args[0] === "object" &&
        (args[0] as { command?: string; replayed?: boolean }).command ===
          "counter.increment" &&
        (args[0] as { replayed?: boolean }).replayed === false
      ) {
        faults.dropNextAck = false;
        return true;
      }
      if (event === "pulse.event") {
        if (broadcastFault === "skip") return true;
        if (broadcastFault === "duplicate") origEmit(event, ...args);
      }
      return origEmit(event, ...args);
    }) as typeof socket.emit;
  });

  await new Promise<void>((resolve) => {
    httpServer.listen(options.port ?? 0, options.host ?? "127.0.0.1", () =>
      resolve(),
    );
  });

  const address = httpServer.address() as AddressInfo;
  const baseUrl = `http://${address.address}:${address.port}`;

  async function getRedisLatencyMs(): Promise<number | null> {
    if (!redisClient) return null;
    const t0 = performance.now();
    await redisClient.ping();
    return Number((performance.now() - t0).toFixed(2));
  }

  return {
    url: baseUrl,
    socketPath,
    handle: serverHandle,
    createGuestToken: signGuestToken,
    getState(quizId: string) {
      return quizzes.get(quizId);
    },
    getMutationCount() {
      return counterService.getMutationCount();
    },
    getRedisLatencyMs,
    reset() {
      quizzes = createSeededQuizzes();
      revokedActors.clear();
      counterService = makeCounterService();
    },
    async close() {
      await serverHandle?.close();
      await new Promise<void>((resolve) => httpServer.close(() => resolve()));
      if (redisClient) {
        await redisClient.quit();
      }
    },
  };
}

const isMain =
  typeof process !== "undefined" &&
  process.argv[1]?.endsWith("scriptedServer.ts");

if (isMain) {
  const port = Number(process.env.PULSE_SCRIPTED_PORT ?? "4100");
  const redisUrl = process.env.REDIS_URL;
  void startScriptedPulseServer({ port, redisUrl }).then((srv) => {
    console.log(
      `[pulse-scripted-server] listening at ${srv.url} (socketPath=${srv.socketPath})`,
    );
  });
}
