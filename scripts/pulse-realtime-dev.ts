/**
 * Local Pulse realtime server with fake users, for /pulse/realtime-test only.
 * Quiz state is in memory; presence uses the Redis in REDIS_URL.
 *
 *   pnpm tsx scripts/pulse-realtime-dev.ts
 *   curl http://127.0.0.1:3055/block/P2     (also: unblock, demote, promote, presence)
 */
import "../src/lib/env";

import { randomUUID } from "node:crypto";
import { createServer } from "node:http";

import { PULSE_TEST_ACTORS } from "@/lib/pulse/realtime/fixtures";
import { createPulsePresence } from "@/lib/pulse/realtime/presence";
import type { PulseSourceQuizState } from "@/lib/pulse/realtime/projector";
import {
  makePulseRealtimeError,
  pulseCommandMessageSchema,
  type PulseVerifiedActor,
} from "@/lib/pulse/realtime/protocol";
import { attachPulseSocketServer } from "@/lib/pulse/realtime/socketServer";

const PORT = 3055;
const isoNow = () => new Date().toISOString();
const quizzes = new Map(
  ["A", "B"].map((quizId): [string, PulseSourceQuizState] => [
    quizId,
    { quizId, version: 10, serverTime: isoNow(), status: "lobby", counter: 0 },
  ]),
);
const users = new Map<string, PulseVerifiedActor>(
  Object.entries(PULSE_TEST_ACTORS),
);
const blocked = new Set<string>();
const denied = {
  ok: false,
  error: makePulseRealtimeError("PULSE_NOT_AUTHORIZED", "Access refused."),
} as const;

const presence = createPulsePresence({ keyPrefix: "pulse:dev-presence" });
const http = createServer(async (request, response) => {
  const [, action, id = ""] = (request.url ?? "").split("/");
  const actor = users.get(id);
  if (!actor) {
    response.writeHead(404).end("Use /<action>/<H|P1|P2>\n");
    return;
  }
  if (action === "block") blocked.add(id);
  if (action === "unblock") blocked.delete(id);
  if (action === "demote") users.set(id, { ...actor, role: "participant" });
  if (action === "promote") users.set(id, { ...actor, role: "cohost" });
  if (action !== "presence") {
    for (const quizId of quizzes.keys()) {
      await server.refreshUserAccess(quizId, actor);
    }
  }
  const counts = await Promise.all(
    [...quizzes.keys()].map(async (quizId) => [
      quizId,
      await presence.countConnections(quizId, actor),
    ]),
  );
  response.end(
    `${JSON.stringify({ user: id, blocked: blocked.has(id), connections: Object.fromEntries(counts) })}\n`,
  );
});

const server = attachPulseSocketServer(http, {
  corsOrigins: ["http://localhost:3000", "http://127.0.0.1:3000"],
  hooks: presence.hooks,
  identityResolver: {
    async resolveIdentity({ auth }) {
      const id = String(auth.user);
      if (!users.has(id)) return denied;
      return {
        ok: true,
        identity: { kind: "participant", iitgUserId: id, email: "" },
      };
    },
  },
  membershipResolver: {
    async resolveViewer({ quizId, identity }) {
      const id = identity.kind === "participant" ? identity.iitgUserId : "";
      const actor = users.get(id);
      if (!actor || blocked.has(id) || !quizzes.has(quizId)) return denied;
      return { ok: true, viewer: { quizId, actor, isPresenter: false } };
    },
  },
  loadQuizState: async (quizId) => quizzes.get(quizId) ?? null,
  async handleCommand(raw) {
    const { quizId, requestId, idempotencyKey, command, payload } =
      pulseCommandMessageSchema.parse(raw);
    const quiz = quizzes.get(quizId)!;
    const delta = Number(payload.delta);
    const next = {
      ...quiz,
      version: quiz.version + 1,
      serverTime: isoNow(),
      counter: (quiz.counter ?? 0) + delta,
    };
    quizzes.set(quizId, next);
    server.deliverEvent({
      eventId: randomUUID(),
      quizId,
      version: next.version,
      type: "counter.incremented",
      serverTime: next.serverTime,
      audience: "base",
      payload: { delta, value: next.counter },
    });
    return {
      type: "pulse.ack",
      ok: true,
      quizId,
      requestId,
      idempotencyKey,
      command,
      version: next.version,
      serverTime: next.serverTime,
      replayed: false,
    };
  },
});

http.listen(PORT, "127.0.0.1", () => {
  console.log(`Pulse realtime test server on http://127.0.0.1:${PORT}`);
});
