import { randomUUID } from "node:crypto";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { io } from "socket.io-client";
import { afterEach, describe, expect, it, vi } from "vitest";

import {
  createGuestRecoveryToken,
  verifyGuestRecoveryToken,
} from "@/lib/pulse/realtime/auth";
import { createPulseClientStore } from "@/lib/pulse/realtime/clientStore";
import { PULSE_TEST_ACTORS } from "@/lib/pulse/realtime/fixtures";
import { createPulsePresence } from "@/lib/pulse/realtime/presence";
import type { PulseSourceQuizState } from "@/lib/pulse/realtime/projector";
import {
  makePulseRealtimeError,
  type PulseVerifiedActor,
} from "@/lib/pulse/realtime/protocol";
import { attachPulseSocketServer } from "@/lib/pulse/realtime/socketServer";
import { getRedis } from "@/lib/redis";

const { H, P1, P2 } = PULSE_TEST_ACTORS;
const GUEST_SECRET = "test-guest-secret-at-least-32-characters-long";
const cleanups: Array<() => Promise<unknown> | void> = [];

afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

function isolatedPresence(now?: () => number) {
  const keyPrefix = `pulse:test-presence:${randomUUID()}`;
  const create = () => {
    const presence = createPulsePresence({ keyPrefix, ttlMs: 45_000, now });
    cleanups.push(presence.close);
    return presence;
  };
  cleanups.push(async () => {
    const redis = await getRedis();
    const keys = await redis.keys(`${keyPrefix}:*`);
    if (keys.length) await redis.del(keys);
  });
  return { keyPrefix, create };
}

describe("presence service", () => {
  it("keeps a user online until the last tab closes, per quiz", async () => {
    const { keyPrefix, create } = isolatedPresence();
    const presence = create();
    await presence.add("tab-1", "A", P2);
    await presence.add("tab-2", "A", P2);
    const redis = await getRedis();
    expect(await redis.zCard(`${keyPrefix}:A:guest:P2`)).toBe(2);
    expect(await presence.countConnections("A", P2)).toBe(2);
    expect(await presence.isOnline("B", P2)).toBe(false);
    expect(await presence.isOnline("A", P1)).toBe(false);

    await presence.remove("tab-1");
    expect(await presence.isOnline("A", P2)).toBe(true);
    await presence.remove("tab-2");
    expect(await presence.isOnline("A", P2)).toBe(false);
  });

  it("ignores a late disconnect or leave from an older connection", async () => {
    const presence = isolatedPresence().create();
    await presence.add("old", "A", P2);
    await presence.add("new", "A", P2);
    await presence.remove("old");
    await presence.remove("old");
    expect(await presence.isOnline("A", P2)).toBe(true);

    await presence.add("new", "B", P2);
    await presence.remove("new", "A");
    expect(await presence.isOnline("A", P2)).toBe(false);
    expect(await presence.isOnline("B", P2)).toBe(true);
  });

  it("does not let a join or refresh land after its own disconnect", async () => {
    const presence = isolatedPresence().create();
    const joining = presence.add("tab-1", "A", P2);
    const refreshing = presence.refresh();
    await Promise.all([presence.remove("tab-1"), joining, refreshing]);
    expect(await presence.isOnline("A", P2)).toBe(false);
  });

  it("expires connections of a crashed process and refreshes live ones", async () => {
    let time = 1_000_000;
    const { keyPrefix, create } = isolatedPresence(() => time);
    const crashed = create();
    const alive = create();
    await crashed.add("crashed", "A", P2);
    await alive.add("alive", "A", P2);
    await alive.add("p1", "A", P1);

    time += 30_000;
    await alive.refresh();
    time += 20_000;
    expect(await alive.countConnections("A", P2)).toBe(1);
    time += 25_000;
    expect(await alive.isOnline("A", P2)).toBe(false);

    const redis = await getRedis();
    const ttls = await Promise.all(
      (await redis.keys(`${keyPrefix}:*`)).map((key) => redis.pTTL(key)),
    );
    expect(ttls).toHaveLength(2);
    for (const ttl of ttls) expect(ttl).toBeGreaterThan(0);
  });
});

describe("client, socket server and presence together", () => {
  async function start() {
    const users = new Map<string, PulseVerifiedActor>([
      ["H", H],
      ["P1", P1],
      ["P2", P2],
    ]);
    const blocked = new Set<string>();
    const denied = {
      ok: false,
      error: makePulseRealtimeError("PULSE_NOT_AUTHORIZED", "Refused."),
    } as const;
    let source: PulseSourceQuizState = {
      quizId: "A",
      version: 10,
      serverTime: "2026-12-22T10:00:00Z",
      status: "live",
      participants: ["P1", "P2"].map((id, index) => ({
        participantId: `part-${id}`,
        actorId: id,
        displayName: `Player ${id}`,
        email: `${id}@iitg.ac.in`,
        registrationResponses: {},
        removed: false,
        blocked: false,
        score: index + 1,
      })),
    };
    const presence = isolatedPresence().create();
    const http = createServer();
    const server = attachPulseSocketServer(http, {
      hooks: presence.hooks,
      identityResolver: {
        async resolveIdentity({ auth, quizId }) {
          if (auth.guestToken !== undefined) {
            const verified = verifyGuestRecoveryToken(auth.guestToken, {
              expectedQuizId: quizId ?? "",
              secret: GUEST_SECRET,
            });
            if (!verified.ok) return verified;
            const { participantId } = verified;
            return {
              ok: true,
              identity: {
                kind: "guest",
                quizId: verified.quizId,
                participantId,
              },
            };
          }
          return {
            ok: true,
            identity: {
              kind: "participant",
              iitgUserId: String(auth.user),
              email: "",
            },
          };
        },
      },
      membershipResolver: {
        async resolveViewer({ quizId, identity }) {
          const id =
            identity.kind === "participant"
              ? identity.iitgUserId
              : identity.kind === "guest"
                ? identity.participantId
                : "";
          const actor = users.get(id);
          if (!actor || blocked.has(id)) return denied;
          return {
            ok: true,
            viewer: { quizId, actor, isPresenter: id === "H" },
          };
        },
      },
      loadQuizState: async (quizId) => ({ ...source, quizId }),
    });
    await new Promise<void>((resolve) => http.listen(0, "127.0.0.1", resolve));
    const url = `http://127.0.0.1:${(http.address() as AddressInfo).port}`;
    cleanups.push(async () => {
      await server.close();
      http.close();
    });

    // Guests use a signed 4.2 recovery token; everyone else a session.
    const guestToken = createGuestRecoveryToken({
      quizId: "A",
      participantId: "P2",
      secret: GUEST_SECRET,
    });

    function openTab(user: string) {
      let online = true;
      let socket: ReturnType<typeof io> | undefined;
      const client = createPulseClientStore({
        getAuth: () => {
          if (!online) throw new Error("offline");
          return user === "P2" ? { guestToken } : { user };
        },
        createTransport: (auth) =>
          (socket = io(url, {
            path: "/api/pulse/socket",
            transports: ["websocket"],
            autoConnect: false,
            forceNew: true,
            reconnection: false,
            auth,
          })),
      });
      cleanups.push(client.close);
      client.open("A");
      return {
        client,
        state: client.store.getState,
        goOffline() {
          online = false;
          socket?.io.engine.close();
        },
        goOnline() {
          online = true;
        },
      };
    }
    const status = (tab: ReturnType<typeof openTab>, expected: string) =>
      vi.waitFor(() => expect(tab.state().status).toBe(expected), 5_000);

    return {
      server,
      presence,
      users,
      blocked,
      openTab,
      status,
      source: () => source,
      /** Commits one public status change and broadcasts it. */
      change(next: PulseSourceQuizState["status"]) {
        source = { ...source, version: source.version + 1, status: next };
        server.deliverEvent({
          eventId: randomUUID(),
          quizId: "A",
          version: source.version,
          type: "quiz.state.changed",
          serverTime: source.serverTime,
          audience: "base",
          payload: { status: next },
        });
      },
    };
  }

  it.each(["P1", "P2"] as const)(
    "recovers %s after a drop, then clears data if blocked while offline",
    async (user) => {
      const actor = PULSE_TEST_ACTORS[user];
      const { presence, blocked, openTab, status, change } = await start();
      const first = openTab(user);
      const second = openTab(user);
      await status(first, "synchronized");
      await status(second, "synchronized");
      await vi.waitFor(async () =>
        expect(await presence.countConnections("A", actor)).toBe(2),
      );

      first.client.close();
      await vi.waitFor(async () =>
        expect(await presence.countConnections("A", actor)).toBe(1),
      );
      expect(second.state().status).toBe("synchronized");

      const before = second.state();
      expect(before.view).toHaveProperty("self.participantId", `part-${user}`);
      second.goOffline();
      await status(second, "reconnecting");
      await vi.waitFor(async () =>
        expect(await presence.isOnline("A", actor)).toBe(false),
      );
      change("paused");
      second.goOnline();
      await status(second, "synchronized");
      expect(second.state()).toMatchObject({
        role: before.role,
        lastReceivedVersion: 11,
        quiz: { status: "paused" },
        view: { self: before.view.self },
      });

      second.goOffline();
      await status(second, "reconnecting");
      blocked.add(user);
      second.goOnline();
      await status(second, "access_denied");
      expect(second.state()).toMatchObject({
        quiz: null,
        view: {},
        role: null,
      });
      expect(await presence.isOnline("A", actor)).toBe(false);
    },
  );

  it("restores the same guest after a page refresh", async () => {
    const { presence, openTab, status, change } = await start();
    const before = openTab("P2");
    await status(before, "synchronized");
    const { self } = before.state().view;
    before.client.close();
    change("paused");

    const after = openTab("P2");
    await status(after, "synchronized");
    expect(after.state()).toMatchObject({
      role: "guest",
      quiz: { status: "paused" },
      view: { self },
    });
    await vi.waitFor(async () =>
      expect(await presence.countConnections("A", P2)).toBe(1),
    );
  });

  it("applies a demotion, then a removal, made while both tabs are offline", async () => {
    const { presence, users, openTab, status } = await start();
    const tabs = [openTab("H"), openTab("H")];
    const asParticipant = { kind: "participant", id: "H" } as const;
    for (const tab of tabs) await status(tab, "synchronized");

    for (const tab of tabs) tab.goOffline();
    for (const tab of tabs) await status(tab, "reconnecting");
    users.set("H", { ...asParticipant, role: "participant" });
    for (const tab of tabs) tab.goOnline();
    for (const tab of tabs) {
      await status(tab, "synchronized");
      expect(tab.state().role).toBe("participant");
      expect(tab.state().view).not.toHaveProperty("participants");
    }
    await vi.waitFor(async () => {
      expect(await presence.countConnections("A", asParticipant)).toBe(2);
      expect(await presence.isOnline("A", H)).toBe(false);
    });

    for (const tab of tabs) tab.goOffline();
    for (const tab of tabs) await status(tab, "reconnecting");
    users.delete("H");
    for (const tab of tabs) tab.goOnline();
    for (const tab of tabs) {
      await status(tab, "access_denied");
      expect(tab.state()).toMatchObject({ role: null, quiz: null, view: {} });
    }
  });

  it("moves a connected host to participant permissions at the same version", async () => {
    const { server, presence, users, openTab, status } = await start();
    const host = openTab("H");
    await status(host, "synchronized");
    expect(host.state()).toMatchObject({ role: "presenter" });
    expect(host.state().view).toHaveProperty("participants");

    users.set("H", { kind: "participant", id: "H", role: "participant" });
    await server.refreshUserAccess("A", H);
    await vi.waitFor(() =>
      expect(host.state()).toMatchObject({
        status: "synchronized",
        role: "participant",
        lastReceivedVersion: 10,
      }),
    );
    await vi.waitFor(async () => {
      expect(
        await presence.isOnline("A", { kind: "participant", id: "H" }),
      ).toBe(true);
      expect(await presence.isOnline("A", H)).toBe(false);
    });
    expect(host.state().view).not.toHaveProperty("participants");
  });

  it("does not pause the quiz or move the presenter when a participant leaves", async () => {
    const { presence, openTab, status, source } = await start();
    const host = openTab("H");
    const participant = openTab("P1");
    await status(host, "synchronized");
    await status(participant, "synchronized");
    const before = source();

    participant.goOffline();
    await vi.waitFor(async () =>
      expect(await presence.isOnline("A", P1)).toBe(false),
    );
    expect(source()).toBe(before);
    expect(host.state()).toMatchObject({
      status: "synchronized",
      role: "presenter",
      quiz: { status: "live" },
    });
    expect(await presence.isOnline("A", H)).toBe(true);
  });
});
