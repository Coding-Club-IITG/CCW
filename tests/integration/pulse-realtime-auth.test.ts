import { createServer, type Server as HttpServer } from "node:http";
import type { AddressInfo } from "node:net";
import { io as createClient, type Socket as ClientSocket } from "socket.io-client";
import { afterEach, describe, expect, it, vi } from "vitest";

import {
  createGuestRecoveryToken,
  verifyGuestRecoveryToken,
  type PulseMembershipResolver,
  type PulseSocketIdentityResolver,
} from "@/lib/pulse/realtime/auth";
import type { PulseViewer } from "@/lib/pulse/realtime/permissions";
import type { PulseSourceQuizState } from "@/lib/pulse/realtime/projector";
import { makePulseRealtimeError } from "@/lib/pulse/realtime/protocol";
import {
  attachPulseSocketServer,
  type PulseSocketServerHandle,
} from "@/lib/pulse/realtime/socketServer";
import { PULSE_ACCESS_ENDED_MESSAGE } from "@/lib/pulse/roomLookup";

const GUEST_SECRET = "test-guest-secret-at-least-32-characters-long";

const seededState: PulseSourceQuizState = {
  quizId: "A",
  version: 10,
  serverTime: "2026-12-22T10:00:00Z",
  status: "live",
  activeSlideId: "q1",
  question: {
    slideId: "q1",
    prompt: "Capital of Assam?",
    options: ["Dispur", "Guwahati"],
    correctOptions: [0],
    answerRevealed: false,
  },
  aggregates: { participantCount: 2, optionCounts: { "0": 1, "1": 1 } },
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
  internal: { serverSecret: "NEVER_LEAK" },
};

function waitForEvent<T>(socket: ClientSocket, event: string): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(
      () => reject(new Error(`Timed out waiting for ${event}`)),
      3000,
    );
    socket.once(event, (payload: T) => {
      clearTimeout(timer);
      resolve(payload);
    });
  });
}

function connectClient(
  url: string,
  auth: Record<string, unknown>,
): Promise<ClientSocket> {
  return new Promise((resolve, reject) => {
    const client = createClient(url, {
      path: "/api/pulse/socket",
      transports: ["websocket"],
      forceNew: true,
      reconnection: false,
      auth,
    });
    client.once("connect", () => resolve(client));
    client.once("connect_error", (err) => {
      client.close();
      reject(err);
    });
  });
}

type FakeMembership = {
  role: "owner" | "cohost" | "participant" | "guest";
  isPresenter?: boolean;
  blocked?: boolean;
  removed?: boolean;
};

const servers: Array<{ http: HttpServer; socket: PulseSocketServerHandle }> = [];
const clients: ClientSocket[] = [];

afterEach(async () => {
  for (const client of clients.splice(0)) {
    client.close();
  }
  for (const server of servers.splice(0)) {
    await server.socket.close();
    await new Promise<void>((resolve) => server.http.close(() => resolve()));
  }
});

async function startFixtureServer() {
  const membership = new Map<string, FakeMembership>([
    ["A:user:H", { role: "owner", isPresenter: false }],
    ["A:user:PR", { role: "cohost", isPresenter: true }],
    ["A:user:PV", { role: "cohost", isPresenter: false }],
    ["A:participant:P1", { role: "participant" }],
    ["A:guest:part-2", { role: "guest" }],
    ["B:guest:part-b", { role: "guest" }],
  ]);

  const lifecycle = {
    onConnect: vi.fn(),
    onJoin: vi.fn(),
    onLeave: vi.fn(),
    onDisconnect: vi.fn(),
    onAccessRevoked: vi.fn(),
  };

  const identityResolver: PulseSocketIdentityResolver = {
    async resolveIdentity({ auth, quizId }) {
      if (auth.guestToken !== undefined) {
        if (!quizId) {
          return {
            ok: false,
            error: makePulseRealtimeError(
              "PULSE_NOT_AUTHORIZED",
              "Missing quizId.",
            ),
          };
        }
        const verified = verifyGuestRecoveryToken(auth.guestToken, {
          expectedQuizId: quizId,
          secret: GUEST_SECRET,
        });
        if (!verified.ok) return verified;
        return {
          ok: true,
          identity: {
            kind: "guest",
            quizId: verified.quizId,
            participantId: verified.participantId,
          },
        };
      }
      if (auth.session === "host-H") {
        return {
          ok: true,
          identity: {
            kind: "user",
            userId: "H",
            email: "h@iitg.ac.in",
            authProvider: "microsoft",
            access: "Member",
            displayName: "Host H",
          },
        };
      }
      if (auth.session === "presenter-PR") {
        return {
          ok: true,
          identity: {
            kind: "user",
            userId: "PR",
            email: "pr@iitg.ac.in",
            authProvider: "microsoft",
            access: "Member",
            displayName: "Presenter PR",
          },
        };
      }
      if (auth.session === "presenter-view-PV") {
        return {
          ok: true,
          identity: {
            kind: "user",
            userId: "PV",
            email: "pv@iitg.ac.in",
            authProvider: "microsoft",
            access: "Member",
            displayName: "Presenter View",
          },
        };
      }
      if (auth.session === "participant-P1") {
        return {
          ok: true,
          identity: {
            kind: "participant",
            iitgUserId: "P1",
            email: "p1@iitg.ac.in",
            displayName: "Participant P1",
          },
        };
      }
      return {
        ok: false,
        error: makePulseRealtimeError("PULSE_NOT_AUTHORIZED", "Unauthorized."),
      };
    },
  };

  const membershipResolver: PulseMembershipResolver = {
    async resolveViewer({ quizId, identity, requestPresenterView }) {
      const id =
        identity.kind === "user"
          ? identity.userId
          : identity.kind === "participant"
            ? identity.iitgUserId
            : identity.participantId;
      const entry = membership.get(`${quizId}:${identity.kind}:${id}`);
      if (!entry || entry.blocked || entry.removed) {
        return {
          ok: false,
          error: makePulseRealtimeError(
            "PULSE_NOT_AUTHORIZED",
            PULSE_ACCESS_ENDED_MESSAGE,
          ),
        };
      }
      const actorId =
        identity.kind === "guest" && id === "part-2" ? "P2" : id;
      const viewer: PulseViewer = {
        quizId,
        actor: {
          kind:
            entry.role === "owner" || entry.role === "cohost"
              ? "host"
              : entry.role,
          id: actorId,
          role: entry.role,
          displayName: identity.displayName,
        },
        isPresenter: Boolean(entry.isPresenter),
        isPresenterView: requestPresenterView === true,
      };
      return { ok: true, viewer };
    },
  };

  const http = createServer();
  const socket = attachPulseSocketServer(http, {
    identityResolver,
    membershipResolver,
    loadQuizState: async (quizId) => (quizId === "A" ? seededState : null),
    handleCommand: async (raw, viewer) => {
      const msg = raw as {
        quizId: string;
        requestId: string;
        idempotencyKey: string;
        command: string;
      };
      return {
        type: "pulse.ack",
        ok: true,
        quizId: msg.quizId,
        requestId: msg.requestId,
        idempotencyKey: msg.idempotencyKey,
        command: msg.command,
        version: 11,
        serverTime: "2026-12-22T10:00:01Z",
        replayed: false,
        result: { role: viewer.actor.role },
      };
    },
    hooks: lifecycle,
  });

  await new Promise<void>((resolve) => http.listen(0, "127.0.0.1", resolve));
  const { port } = http.address() as AddressInfo;
  servers.push({ http, socket });
  return { url: `http://127.0.0.1:${port}`, socket, membership, lifecycle };
}

function assertRestrictedFieldsAbsent(payload: unknown) {
  const json = JSON.stringify(payload);
  expect(json).not.toContain("p1@iitg.ac.in");
  expect(json).not.toContain("p2@iitg.ac.in");
  expect(json).not.toContain("P1-REG-PRIVATE");
  expect(json).not.toContain("P2-REG-PRIVATE");
  expect(json).not.toContain("SecretAnonP1");
  expect(json).not.toContain("anon.p1@iitg.ac.in");
  expect(json).not.toContain("correctOptions");
  expect(json).not.toContain("NEVER_LEAK");
}

describe("Pulse Phase 4.2 Socket.IO server & authorization", () => {
  it("projects the same source state across host, presenter, presenter-view, P1, and P2 with exact rooms and command checks", async () => {
    const { url, socket, membership, lifecycle } = await startFixtureServer();
    const p2GuestToken = createGuestRecoveryToken({
      quizId: "A",
      participantId: "part-2",
      secret: GUEST_SECRET,
    });

    const hTab1 = await connectClient(url, { session: "host-H" });
    const hTab2 = await connectClient(url, { session: "host-H" });
    const pr = await connectClient(url, { session: "presenter-PR" });
    const pv = await connectClient(url, { session: "presenter-view-PV" });
    const p1Tab1 = await connectClient(url, { session: "participant-P1" });
    const p1Tab2 = await connectClient(url, { session: "participant-P1" });
    const p2 = await connectClient(url, {
      quizId: "A",
      guestToken: p2GuestToken,
    });
    clients.push(hTab1, hTab2, pr, pv, p1Tab1, p1Tab2, p2);

    const joinAll = async (
      c: ClientSocket,
      requestId: string,
      presenterView?: boolean,
    ) => {
      const ackP = waitForEvent<Record<string, unknown>>(c, "pulse.ack");
      const snapP = waitForEvent<Record<string, unknown>>(c, "pulse.snapshot");
      c.emit("pulse.join", {
        type: "pulse.join",
        quizId: "A",
        requestId,
        ...(presenterView ? { presenterView: true } : {}),
      });
      return { ack: await ackP, snap: await snapP };
    };

    const h1 = await joinAll(hTab1, "j-h1");
    await joinAll(hTab2, "j-h2");
    const prj = await joinAll(pr, "j-pr");
    const pvj = await joinAll(pv, "j-pv", true);
    // P1 tries requesting presenterView -> still placed only in :participants.
    const p1 = await joinAll(p1Tab1, "j-p1-1", true);
    await joinAll(p1Tab2, "j-p1-2");
    const p2j = await joinAll(p2, "j-p2");

    // Verify exact server-derived Socket.IO room counts.
    expect(socket.io.sockets.adapter.rooms.get("pulse:quiz:A")?.size).toBe(7);
    expect(socket.io.sockets.adapter.rooms.get("pulse:quiz:A:hosts")?.size).toBe(
      3,
    ); // H x2 + PR (PV excluded!)
    expect(
      socket.io.sockets.adapter.rooms.get("pulse:quiz:A:presenter")?.size,
    ).toBe(1); // PR only
    expect(
      socket.io.sockets.adapter.rooms.get("pulse:quiz:A:presenter-view")?.size,
    ).toBe(4); // H x2 + PR + PV
    expect(
      socket.io.sockets.adapter.rooms.get("pulse:quiz:A:participants")?.size,
    ).toBe(3); // P1 x2 + P2

    // Host and Presenter see management fields (except internal serverSecret).
    for (const snap of [h1.snap, prj.snap]) {
      const json = JSON.stringify(snap);
      expect(json).toContain("p1@iitg.ac.in");
      expect(json).toContain("P1-REG-PRIVATE");
      expect(json).toContain("SecretAnonP1");
      expect(json).toContain("correctOptions");
      expect(json).not.toContain("NEVER_LEAK");
    }

    // Presenter-view, P1, and P2 must NEVER see restricted fields.
    assertRestrictedFieldsAbsent(pvj.snap);
    assertRestrictedFieldsAbsent(p1.snap);
    assertRestrictedFieldsAbsent(p2j.snap);
    expect(JSON.stringify(p1.snap)).not.toContain("part-2");
    expect(JSON.stringify(p2j.snap)).not.toContain("part-1");
    expect(JSON.stringify(pvj.snap)).toContain("participantCount");

    // Shared base aggregate event strips leaked restricted fields.
    const pvAggP = waitForEvent<{ payload: Record<string, unknown> }>(
      pv,
      "pulse.event",
    );
    const p1AggP = waitForEvent<{ payload: Record<string, unknown> }>(
      p1Tab1,
      "pulse.event",
    );
    socket.deliverEvent({
      eventId: "e11",
      quizId: "A",
      version: 11,
      type: "quiz.aggregates.updated",
      serverTime: "2026-12-22T10:00:01Z",
      audience: "base",
      payload: {
        participantCount: 2,
        optionCounts: { "0": 1, "1": 1 },
        email: "p1@iitg.ac.in",
        correctOptions: [0],
      },
    });
    const [pvAgg, p1Agg] = await Promise.all([pvAggP, p1AggP]);
    expect(pvAgg.payload).toEqual({
      participantCount: 2,
      optionCounts: { "0": 1, "1": 1 },
    });
    expect(p1Agg.payload).toEqual({
      participantCount: 2,
      optionCounts: { "0": 1, "1": 1 },
    });

    // Current permission enforcement on commands.
    const p1HostCmdP = waitForEvent<{
      ok: boolean;
      error: { code: string };
    }>(p1Tab1, "pulse.ack");
    p1Tab1.emit("pulse.command", {
      type: "pulse.command",
      quizId: "A",
      requestId: "r-forbid-1",
      idempotencyKey: "k-forbid-1",
      command: "quiz.start",
      payload: {},
    });
    expect(await p1HostCmdP).toMatchObject({
      ok: false,
      error: { code: "PULSE_NOT_AUTHORIZED" },
    });

    const hPresenterCmdP = waitForEvent<{
      ok: boolean;
      error: { code: string };
    }>(hTab1, "pulse.ack");
    hTab1.emit("pulse.command", {
      type: "pulse.command",
      quizId: "A",
      requestId: "r-forbid-2",
      idempotencyKey: "k-forbid-2",
      command: "presenter.navigate",
      payload: { slideId: "q1" },
    });
    expect(await hPresenterCmdP).toMatchObject({
      ok: false,
      error: { code: "PULSE_NOT_AUTHORIZED" },
    });

    const prPresenterCmdP = waitForEvent<{ ok: boolean; requestId: string }>(
      pr,
      "pulse.ack",
    );
    pr.emit("pulse.command", {
      type: "pulse.command",
      quizId: "A",
      requestId: "r-pr-ok",
      idempotencyKey: "k-pr-ok",
      command: "presenter.navigate",
      payload: { slideId: "q1" },
    });
    expect(await prPresenterCmdP).toMatchObject({
      ok: true,
      requestId: "r-pr-ok",
    });

    // Individual acknowledgement stays strictly private to requesting socket.
    const p2SawAck = vi.fn();
    p2.on("pulse.ack", p2SawAck);
    const cmdAckP = waitForEvent<{ ok: boolean; requestId: string }>(
      p1Tab1,
      "pulse.ack",
    );
    p1Tab1.emit("pulse.command", {
      type: "pulse.command",
      quizId: "A",
      requestId: "r1",
      idempotencyKey: "k1",
      command: "counter.increment",
      payload: { delta: 1 },
    });
    expect(await cmdAckP).toMatchObject({ ok: true, requestId: "r1" });
    await new Promise((resolve) => setTimeout(resolve, 40));
    expect(p2SawAck).not.toHaveBeenCalled();

    // Host-only event reaches H & PR only (never PV, P1, or P2).
    const hSawHostEvent = waitForEvent(hTab1, "pulse.event");
    const pvSawHostEvent = vi.fn();
    const p1SawHostEvent = vi.fn();
    pv.on("pulse.event", pvSawHostEvent);
    p1Tab1.on("pulse.event", p1SawHostEvent);
    socket.deliverEvent({
      eventId: "e12",
      quizId: "A",
      version: 12,
      type: "host.note",
      serverTime: "2026-12-22T10:00:02Z",
      audience: "hosts",
      payload: { note: "HOST_ONLY" },
    });
    expect(await hSawHostEvent).toMatchObject({
      type: "host.note",
      payload: { note: "HOST_ONLY" },
    });
    await new Promise((resolve) => setTimeout(resolve, 40));
    expect(pvSawHostEvent).not.toHaveBeenCalled();
    expect(p1SawHostEvent).not.toHaveBeenCalled();

    // Demote host H -> BOTH tabs swap out of :hosts and stop getting host-only events.
    membership.set("A:user:H", { role: "participant" });
    const h1Refreshed = waitForEvent<{ state: { viewerRole: string } }>(
      hTab1,
      "pulse.snapshot",
    );
    const h2Refreshed = waitForEvent<{ state: { viewerRole: string } }>(
      hTab2,
      "pulse.snapshot",
    );
    expect(
      await socket.refreshUserAccess("A", { kind: "host", id: "H" }),
    ).toEqual({ updated: 2, revoked: 0 });
    expect((await h1Refreshed).state.viewerRole).toBe("participant");
    expect((await h2Refreshed).state.viewerRole).toBe("participant");
    expect(
      socket.io.sockets.adapter.rooms.get("pulse:quiz:A:hosts")?.size,
    ).toBe(1); // Only PR remains

    const hAfterDemotion = vi.fn();
    hTab1.on("pulse.event", hAfterDemotion);
    socket.deliverEvent({
      eventId: "e13",
      quizId: "A",
      version: 13,
      type: "host.note",
      serverTime: "2026-12-22T10:00:03Z",
      audience: "hosts",
      payload: { note: "MUST_NOT_ARRIVE" },
    });
    await new Promise((resolve) => setTimeout(resolve, 40));
    expect(hAfterDemotion).not.toHaveBeenCalled();

    // Explicit leave removes subscriptions and triggers onLeave.
    const pvLeaveAckP = waitForEvent<{ ok: boolean }>(pv, "pulse.ack");
    pv.emit("pulse.leave", { requestId: "r-leave-pv" });
    expect(await pvLeaveAckP).toMatchObject({ ok: true });
    expect(lifecycle.onLeave).toHaveBeenCalledTimes(1);

    // Block participant P1 -> BOTH tabs receive generic access-ended and disconnect.
    membership.set("A:participant:P1", { role: "participant", blocked: true });
    const p1Tab1Ended = waitForEvent<{ message: string }>(
      p1Tab1,
      "pulse.access.ended",
    );
    const p1Tab2Ended = waitForEvent<{ message: string }>(
      p1Tab2,
      "pulse.access.ended",
    );
    expect(
      await socket.refreshUserAccess("A", { kind: "participant", id: "P1" }),
    ).toEqual({ updated: 0, revoked: 2 });
    const ended1 = await p1Tab1Ended;
    const ended2 = await p1Tab2Ended;
    expect(ended1.message).toBe(PULSE_ACCESS_ENDED_MESSAGE);
    expect(ended2.message).toBe(PULSE_ACCESS_ENDED_MESSAGE);
    expect(ended1.message.toLowerCase()).not.toContain("block");

    // Disconnect cleanup triggers onDisconnect.
    const prDisconnected = new Promise<void>((resolve) => {
      pr.once("disconnect", () => resolve());
    });
    pr.close();
    await prDisconnected;
    await new Promise((resolve) => setTimeout(resolve, 40));

    expect(lifecycle.onConnect).toHaveBeenCalledTimes(7);
    expect(lifecycle.onJoin).toHaveBeenCalledTimes(7);
    expect(lifecycle.onAccessRevoked).toHaveBeenCalledTimes(2);
    expect(lifecycle.onDisconnect).toHaveBeenCalled();
  });

  it("rejects spoofed roles, tampered/expired/cross-quiz guest credentials, removed and blocked joins", async () => {
    const { url, membership } = await startFixtureServer();

    // Tampered guest signature rejected at handshake.
    const validToken = createGuestRecoveryToken({
      quizId: "A",
      participantId: "part-2",
      secret: GUEST_SECRET,
    });
    const tampered = `${validToken.slice(0, -1)}${validToken.endsWith("A") ? "B" : "A"}`;
    await expect(
      connectClient(url, { quizId: "A", guestToken: tampered }),
    ).rejects.toThrow(/invalid/i);

    // Expired guest token rejected at handshake.
    const expiredToken = createGuestRecoveryToken({
      quizId: "A",
      participantId: "part-2",
      secret: GUEST_SECRET,
      nowMs: Date.now() - 10_000,
      ttlSeconds: 1,
    });
    await expect(
      connectClient(url, { quizId: "A", guestToken: expiredToken }),
    ).rejects.toThrow(/expired/i);

    // Cross-quiz guest token (issued for quiz B, presented for quiz A) rejected.
    const quizBToken = createGuestRecoveryToken({
      quizId: "B",
      participantId: "part-b",
      secret: GUEST_SECRET,
    });
    await expect(
      connectClient(url, { quizId: "A", guestToken: quizBToken }),
    ).rejects.toThrow(/not valid for this quiz/i);

    // Spoofed role on join rejected.
    const p1 = await connectClient(url, { session: "participant-P1" });
    clients.push(p1);
    const spoofedAckP = waitForEvent<{
      ok: boolean;
      error: { code: string };
    }>(p1, "pulse.ack");
    p1.emit("pulse.join", {
      type: "pulse.join",
      quizId: "A",
      requestId: "r-spoof",
      role: "owner",
    });
    expect(await spoofedAckP).toMatchObject({
      ok: false,
      error: { code: "PULSE_INVALID_MESSAGE" },
    });

    // Cross-quiz join denied for P1 (no membership on quiz B).
    const crossQuizAckP = waitForEvent<{
      ok: boolean;
      error: { code: string };
    }>(p1, "pulse.ack");
    p1.emit("pulse.join", {
      type: "pulse.join",
      quizId: "B",
      requestId: "r-cross",
    });
    expect(await crossQuizAckP).toMatchObject({
      ok: false,
      error: { code: "PULSE_NOT_AUTHORIZED" },
    });

    // Removed participant rejected on join with generic access-ended message.
    membership.set("A:participant:P1", { role: "participant", removed: true });
    const removedAckP = waitForEvent<{
      ok: boolean;
      error: { code: string; message: string };
    }>(p1, "pulse.ack");
    p1.emit("pulse.join", {
      type: "pulse.join",
      quizId: "A",
      requestId: "r-removed",
    });
    expect(await removedAckP).toMatchObject({
      ok: false,
      error: {
        code: "PULSE_NOT_AUTHORIZED",
        message: PULSE_ACCESS_ENDED_MESSAGE,
      },
    });

    // Blocked participant rejected on join with generic access-ended message.
    membership.set("A:participant:P1", { role: "participant", blocked: true });
    const blockedAckP = waitForEvent<{
      ok: boolean;
      error: { code: string; message: string };
    }>(p1, "pulse.ack");
    p1.emit("pulse.join", {
      type: "pulse.join",
      quizId: "A",
      requestId: "r-blocked",
    });
    expect(await blockedAckP).toMatchObject({
      ok: false,
      error: {
        code: "PULSE_NOT_AUTHORIZED",
        message: PULSE_ACCESS_ENDED_MESSAGE,
      },
    });
  });
});
