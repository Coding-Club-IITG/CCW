import { NextRequest } from "next/server";
import { randomUUID } from "node:crypto";
import mongoose from "mongoose";
import {
  afterAll,
  afterEach,
  beforeAll,
  describe,
  expect,
  it,
  vi,
} from "vitest";

import { GET as adminList } from "@/app/api/admin/pulse/[quizId]/participants/route";
import {
  GET as adminResponses,
  PATCH as adminAction,
} from "@/app/api/admin/pulse/[quizId]/participants/[participantId]/route";
import { GET as hostList } from "@/app/api/pulse/host/[quizId]/participants/route";
import {
  GET as hostResponses,
  PATCH as hostAction,
} from "@/app/api/pulse/host/[quizId]/participants/[participantId]/route";
import { GET as roomLookup } from "@/app/api/pulse/room/[roomCode]/route";
import { requirePulseParticipant } from "@/lib/pulse/participants";
import { PULSE_ACCESS_ENDED_MESSAGE } from "@/lib/pulse/roomLookup";
import PulseAuditEvent from "@/models/PulseAuditEvent";
import PulseParticipant from "@/models/PulseParticipant";
import PulseQuiz from "@/models/PulseQuiz";
import User from "@/models/User";

import {
  clearTestMongo,
  startTestMongo,
  stopTestMongo,
} from "../utils/mongodb";

const { getSession } = vi.hoisted(() => ({ getSession: vi.fn() }));
vi.mock("@/lib/auth", () => ({ auth: { api: { getSession } } }));
vi.mock("@/lib/mongodb", () => ({
  dbConnect: async () => undefined,
  default: async () => undefined,
}));

const origin = "http://127.0.0.1:3000";
const sessions = new Map<string, unknown>();

let participantAuth: typeof import("@/lib/pulse/participantAuth");

function request(
  path: string,
  as: string | null,
  options: {
    method?: string;
    body?: unknown;
    requestOrigin?: string | null;
    cookie?: string;
  } = {},
) {
  const headers: Record<string, string> = {};
  if (as) headers["x-test-user"] = as;
  if (options.cookie) headers.cookie = options.cookie;
  const reqOrigin =
    options.requestOrigin === undefined ? origin : options.requestOrigin;
  if (reqOrigin) headers.origin = reqOrigin;
  if (options.body !== undefined) headers["content-type"] = "application/json";
  return new Request(`${origin}${path}`, {
    method: options.method ?? "GET",
    headers,
    ...(options.body === undefined
      ? {}
      : { body: JSON.stringify(options.body) }),
  });
}

async function makeUser(
  email: string,
  access: "Member" | "Head" | "Admin" = "Member",
  authProvider: string | undefined = "microsoft",
) {
  const user = await User.create({
    email,
    name: email.split("@")[0],
    access,
    roles: [{ position: "OC" }],
    ...(access === "Head" ? { managedModules: ["Software Development"] } : {}),
  });
  const key = `${email}:${authProvider ?? "none"}`;
  sessions.set(key, {
    user: { id: user.id, email, access },
    session: { authProvider },
  });
  return { id: user.id as string, email, key };
}

let roomSeq = 0;
const ALPHABET = "ABCDEFGHJKMNPQRSTUVWXYZ23456789";
function nextRoomCode() {
  roomSeq += 1;
  return Array.from(
    { length: 6 },
    (_, i) =>
      ALPHABET[Math.floor(roomSeq / ALPHABET.length ** i) % ALPHABET.length],
  ).join("");
}

async function makeQuiz(
  owner: { id: string; email: string },
  coHost?: { id: string; email: string },
  extra: Record<string, unknown> = {},
) {
  const quiz = await PulseQuiz.create({
    title: "Moderation Quiz",
    roomCode: nextRoomCode(),
    status: "lobby_open",
    participantCount: 0,
    ownerId: owner.id,
    coHostIds: coHost ? [coHost.id] : [],
    hostAssignments: [
      {
        email: owner.email,
        role: "owner",
        userId: owner.id,
        assignedBy: owner.id,
      },
      ...(coHost
        ? [
            {
              email: coHost.email,
              role: "cohost",
              userId: coHost.id,
              assignedBy: owner.id,
            },
          ]
        : []),
    ],
    registration: {
      allowIITGAccounts: true,
      allowGuests: false,
      maxParticipants: 2,
      allowLateJoin: false,
      fields: [
        {
          fieldId: "team",
          type: "short-text",
          label: "Team name",
          required: true,
          options: [],
        },
        {
          fieldId: "track",
          type: "single-select",
          label: "Track",
          required: false,
          options: ["Web", "Systems"],
        },
      ],
    },
    ...extra,
  });
  return quiz;
}

let participantSequence = 0;

async function makeParticipant(
  quizId: mongoose.Types.ObjectId,
  displayName: string,
  extra: {
    responses?: Record<string, unknown>;
    registration?: "pending" | "registered" | "removed";
    removed?: boolean;
    blocked?: boolean;
  } = {},
) {
  const identity = {
    iitgUserId: randomUUID(),
    email: `${displayName.toLowerCase().replace(/\s+/g, ".")}@iitg.ac.in`,
    displayName,
  };
  const visibleSuffix = "#" + String(++participantSequence).padStart(4, "0");
  const doc = await PulseParticipant.create({
    quizId,
    identity: {
      ...identity,
      visibleSuffix,
      visibleName: displayName + visibleSuffix,
    },
    state: {
      registration: extra.registration ?? "registered",
      removed: extra.removed ?? false,
      blocked: extra.blocked ?? false,
    },
    registrationResponses: extra.responses ?? {},
  });
  const cookie = `${participantAuth.participantCookie.name}=${await participantAuth.encodeParticipantSession(identity)}`;
  return { doc, identity, cookie };
}

async function joinRoom(roomCode: string, cookie: string) {
  const response = await roomLookup(
    new NextRequest(`${origin}/api/pulse/room/${roomCode}?join=1`, {
      headers: { cookie },
    }),
    { params: Promise.resolve({ roomCode }) },
  );
  return { status: response.status, body: await response.json() };
}

beforeAll(async () => {
  getSession.mockImplementation(
    async ({ headers }: { headers: Headers }) =>
      sessions.get(headers.get("x-test-user") ?? "") ?? null,
  );
  await startTestMongo();
  await Promise.all([
    User.init(),
    PulseQuiz.init(),
    PulseParticipant.init(),
    PulseAuditEvent.init(),
  ]);
  participantAuth = await import("@/lib/pulse/participantAuth");
});

afterEach(async () => {
  sessions.clear();
  await clearTestMongo();
});

afterAll(stopTestMongo);

describe("Pulse participant management & access control", () => {
  it("lists participants without leaking emails, user IDs, or registration answers", async () => {
    const owner = await makeUser("owner@iitg.ac.in");
    const cohost = await makeUser("cohost@iitg.ac.in");
    const admin = await makeUser("admin@iitg.ac.in", "Head");
    const quiz = await makeQuiz(owner, cohost);
    const alice = await makeParticipant(quiz._id, "Alice", {
      responses: { team: "Alpha", track: "Systems" },
    });
    await makeParticipant(quiz._id, "Bob");

    for (const [handler, actor] of [
      [hostList, owner.key],
      [hostList, cohost.key],
      [adminList, admin.key],
    ] as const) {
      const response = await handler(
        request(`/api/pulse/host/${quiz.id}/participants`, actor),
        { params: Promise.resolve({ quizId: quiz.id }) },
      );
      expect(response.status).toBe(200);
      expect(response.headers.get("cache-control")).toBe("no-store");
      const json = await response.json();
      expect(json.ok).toBe(true);
      expect(json.data.items).toHaveLength(2);
      expect(json.data.items[0]).toMatchObject({
        id: alice.doc.id,
        label: "Alice",
        registrationState: "registered",
        displayState: "registered",
        removed: false,
        blocked: false,
        hasResponses: true,
      });
      expect(json.data.items[1]).toMatchObject({
        label: "Bob",
        hasResponses: false,
      });
      const serialized = JSON.stringify(json);
      expect(serialized).not.toContain("Alpha");
      expect(serialized).not.toContain("alice@iitg.ac.in");
      expect(serialized).not.toContain(alice.identity.iitgUserId);
    }
  });

  it("exposes registration answers only to owner, co-hosts, and admins in configured order", async () => {
    const owner = await makeUser("owner@iitg.ac.in");
    const cohost = await makeUser("cohost@iitg.ac.in");
    const admin = await makeUser("admin@iitg.ac.in", "Admin");
    const quiz = await makeQuiz(owner, cohost);
    const alice = await makeParticipant(quiz._id, "Alice", {
      responses: { team: "Alpha", track: "Web", legacyNote: "Hello" },
    });

    for (const [handler, actor] of [
      [hostResponses, owner.key],
      [hostResponses, cohost.key],
      [adminResponses, admin.key],
    ] as const) {
      const response = await handler(
        request(
          `/api/pulse/host/${quiz.id}/participants/${alice.doc.id}`,
          actor,
        ),
        {
          params: Promise.resolve({
            quizId: quiz.id,
            participantId: alice.doc.id,
          }),
        },
      );
      expect(response.status).toBe(200);
      expect(response.headers.get("cache-control")).toBe("no-store");
      const json = await response.json();
      expect(json.data).toEqual({
        id: alice.doc.id,
        label: "Alice",
        displayState: "registered",
        fields: [
          {
            fieldId: "team",
            label: "Team name",
            type: "short-text",
            answer: "Alpha",
          },
          {
            fieldId: "track",
            label: "Track",
            type: "single-select",
            answer: "Web",
          },
        ],
        extraResponses: [{ key: "legacyNote", answer: "Hello" }],
      });
      expect(JSON.stringify(json)).not.toContain(alice.identity.iitgUserId);
    }
  });

  it("denies non-hosts, Google sessions, and unassigned admins on host routes", async () => {
    const owner = await makeUser("owner@iitg.ac.in");
    const googleOwner = await makeUser("google@iitg.ac.in", "Member", "google");
    const outsider = await makeUser("outsider@iitg.ac.in");
    const admin = await makeUser("admin@iitg.ac.in", "Admin");
    const quiz = await makeQuiz(owner);
    const alice = await makeParticipant(quiz._id, "Alice", {
      responses: { team: "Secret" },
    });
    const ctx = {
      params: Promise.resolve({
        quizId: quiz.id,
        participantId: alice.doc.id,
      }),
    };

    for (const [actor, expectedCode] of [
      [null, "PULSE_NOT_AUTHORIZED"],
      [outsider.key, "PULSE_NOT_HOST"],
      [googleOwner.key, "PULSE_NOT_HOST"],
      [admin.key, "PULSE_NOT_HOST"],
    ] as const) {
      for (const response of [
        await hostList(
          request(`/api/pulse/host/${quiz.id}/participants`, actor),
          { params: Promise.resolve({ quizId: quiz.id }) },
        ),
        await hostResponses(
          request(
            `/api/pulse/host/${quiz.id}/participants/${alice.doc.id}`,
            actor,
          ),
          ctx,
        ),
        await hostAction(
          request(
            `/api/pulse/host/${quiz.id}/participants/${alice.doc.id}`,
            actor,
            { method: "PATCH", body: { action: "remove" } },
          ),
          ctx,
        ),
        await hostAction(
          request(
            `/api/pulse/host/${quiz.id}/participants/${alice.doc.id}`,
            actor,
            { method: "PATCH", body: { action: "block" } },
          ),
          ctx,
        ),
      ]) {
        expect(response.status).toBe(403);
        const body = await response.json();
        expect(body.error.code).toBe(expectedCode);
        expect(JSON.stringify(body)).not.toContain("Secret");
      }
    }

    // Outsider also denied on admin routes.
    expect(
      (
        await adminList(
          request(`/api/admin/pulse/${quiz.id}/participants`, outsider.key),
          { params: Promise.resolve({ quizId: quiz.id }) },
        )
      ).status,
    ).toBe(403);
    expect(await PulseAuditEvent.countDocuments({ quizId: quiz._id })).toBe(0);
  });

  it("removes a participant, records an audit event, frees capacity, and lets them register again", async () => {
    const owner = await makeUser("owner@iitg.ac.in");
    const quiz = await makeQuiz(owner, undefined, {
      participantCount: 1,
      registration: {
        allowIITGAccounts: true,
        allowGuests: false,
        maxParticipants: 1,
        allowLateJoin: false,
        fields: [],
      },
    });
    const alice = await makeParticipant(quiz._id, "Alice", {
      responses: { team: "Alpha" },
    });
    const bob = await makeParticipant(quiz._id, "Bob");

    // Full before removal: Alice is waiting.
    expect((await joinRoom(quiz.roomCode, alice.cookie)).body.data.entry).toBe(
      "waiting",
    );

    const response = await hostAction(
      request(
        `/api/pulse/host/${quiz.id}/participants/${alice.doc.id}`,
        owner.key,
        { method: "PATCH", body: { action: "remove" } },
      ),
      {
        params: Promise.resolve({
          quizId: quiz.id,
          participantId: alice.doc.id,
        }),
      },
    );
    expect(response.status).toBe(200);
    const json = await response.json();
    expect(json.data).toMatchObject({
      registrationState: "removed",
      displayState: "removed",
      removed: true,
      blocked: false,
    });

    // Participant count decremented so Alice can register again.
    expect((await PulseQuiz.findById(quiz._id).lean())?.participantCount).toBe(
      0,
    );

    // Authorization check rejects removed participant with generic "access ended".
    const authCheck = await requirePulseParticipant(
      request(`/api/pulse/room/${quiz.roomCode}`, null, {
        cookie: alice.cookie,
      }),
      quiz.id,
    );
    expect(authCheck).toEqual({
      ok: false,
      error: { code: "FORBIDDEN", message: PULSE_ACCESS_ENDED_MESSAGE },
    });

    // Room lookup lets a removed participant register again (and never leaks responses).
    const lookup = await joinRoom(quiz.roomCode, alice.cookie);
    expect(lookup.status).toBe(200);
    expect(lookup.body.data.entry).toBe("registration");
    expect(JSON.stringify(lookup.body)).not.toContain("Alpha");

    // Other participants are unaffected and told nothing.
    const bobLookup = await joinRoom(quiz.roomCode, bob.cookie);
    expect(bobLookup.status).toBe(200);
    expect(bobLookup.body.data).toMatchObject({ entry: "waiting" });
    expect(JSON.stringify(bobLookup.body)).not.toContain("Alice");

    // Audit event recorded.
    const audits = await PulseAuditEvent.find({ quizId: quiz._id }).lean();
    expect(audits).toHaveLength(1);
    expect(audits[0]).toMatchObject({
      type: "participant.removed",
      actor: { userId: new mongoose.Types.ObjectId(owner.id), role: "owner" },
      target: { type: "participant", id: alice.doc.id },
      metadata: { previousState: "registered" },
    });

    // Duplicate removal returns conflict without another audit.
    const dup = await hostAction(
      request(
        `/api/pulse/host/${quiz.id}/participants/${alice.doc.id}`,
        owner.key,
        { method: "PATCH", body: { action: "remove" } },
      ),
      {
        params: Promise.resolve({
          quizId: quiz.id,
          participantId: alice.doc.id,
        }),
      },
    );
    expect(dup.status).toBe(409);
    expect(await PulseAuditEvent.countDocuments({ quizId: quiz._id })).toBe(1);
  });

  it("blocks and unblocks a participant, rejecting at join and auth check until unblocked", async () => {
    const owner = await makeUser("owner@iitg.ac.in");
    const cohost = await makeUser("cohost@iitg.ac.in");
    const admin = await makeUser("admin@iitg.ac.in", "Head");
    const quiz = await makeQuiz(owner, cohost);
    const alice = await makeParticipant(quiz._id, "Alice");
    const bob = await makeParticipant(quiz._id, "Bob");
    const ctx = {
      params: Promise.resolve({
        quizId: quiz.id,
        participantId: alice.doc.id,
      }),
    };

    // Co-host blocks Alice.
    const blockRes = await hostAction(
      request(
        `/api/pulse/host/${quiz.id}/participants/${alice.doc.id}`,
        cohost.key,
        { method: "PATCH", body: { action: "block" } },
      ),
      ctx,
    );
    expect(blockRes.status).toBe(200);
    expect((await blockRes.json()).data).toMatchObject({
      displayState: "blocked",
      blocked: true,
      removed: false,
    });

    // Join check and auth check both reject with generic "access ended".
    const blockedLookup = await joinRoom(quiz.roomCode, alice.cookie);
    expect(blockedLookup.status).toBe(403);
    expect(blockedLookup.body.error.message).toBe(PULSE_ACCESS_ENDED_MESSAGE);
    expect(blockedLookup.body.error.message.toLowerCase()).not.toContain(
      "block",
    );

    const blockedAuth = await requirePulseParticipant(
      request(`/api/pulse/room/${quiz.roomCode}`, null, {
        cookie: alice.cookie,
      }),
      quiz.id,
    );
    expect(blockedAuth).toEqual({
      ok: false,
      error: { code: "FORBIDDEN", message: PULSE_ACCESS_ENDED_MESSAGE },
    });

    // Bob sees nothing unusual.
    expect((await joinRoom(quiz.roomCode, bob.cookie)).body.data.entry).toBe(
      "waiting",
    );

    // Admin unblocks Alice via /api/admin/pulse.
    const unblockRes = await adminAction(
      request(
        `/api/admin/pulse/${quiz.id}/participants/${alice.doc.id}`,
        admin.key,
        { method: "PATCH", body: { action: "unblock" } },
      ),
      ctx,
    );
    expect(unblockRes.status).toBe(200);
    expect((await unblockRes.json()).data).toMatchObject({
      displayState: "registered",
      blocked: false,
    });

    // Alice can rejoin and passes authorization check again.
    expect((await joinRoom(quiz.roomCode, alice.cookie)).body.data.entry).toBe(
      "waiting",
    );
    const okAuth = await requirePulseParticipant(
      request(`/api/pulse/room/${quiz.roomCode}`, null, {
        cookie: alice.cookie,
      }),
      quiz.id,
    );
    expect(okAuth).toMatchObject({
      ok: true,
      data: { participantId: alice.doc.id, displayName: "Alice" },
    });

    const events = await PulseAuditEvent.find({ quizId: quiz._id })
      .sort({ createdAt: 1 })
      .lean();
    expect(events.map((e) => [e.type, e.actor.role])).toEqual([
      ["participant.blocked", "cohost"],
      ["participant.unblocked", "admin"],
    ]);
  });

  it("keeps a removed-then-blocked participant un-rejoinable until unblocked, then allows re-registration", async () => {
    const owner = await makeUser("owner@iitg.ac.in");
    const quiz = await makeQuiz(owner);
    const alice = await makeParticipant(quiz._id, "Alice", {
      registration: "removed",
      removed: true,
    });
    const ctx = {
      params: Promise.resolve({
        quizId: quiz.id,
        participantId: alice.doc.id,
      }),
    };

    expect(
      (
        await hostAction(
          request(
            `/api/pulse/host/${quiz.id}/participants/${alice.doc.id}`,
            owner.key,
            { method: "PATCH", body: { action: "block" } },
          ),
          ctx,
        )
      ).status,
    ).toBe(200);
    expect((await joinRoom(quiz.roomCode, alice.cookie)).status).toBe(403);

    expect(
      (
        await hostAction(
          request(
            `/api/pulse/host/${quiz.id}/participants/${alice.doc.id}`,
            owner.key,
            { method: "PATCH", body: { action: "unblock" } },
          ),
          ctx,
        )
      ).status,
    ).toBe(200);
    // Still removed, so they register again instead of silently becoming active.
    expect((await joinRoom(quiz.roomCode, alice.cookie)).body.data.entry).toBe(
      "registration",
    );
    expect(
      (
        await requirePulseParticipant(
          request(`/api/pulse/room/${quiz.roomCode}`, null, {
            cookie: alice.cookie,
          }),
          quiz.id,
        )
      ).ok,
    ).toBe(false);
  });

  it("rolls back participant updates and count changes when auditing fails", async () => {
    const owner = await makeUser("owner@iitg.ac.in");
    const quiz = await makeQuiz(owner, undefined, { participantCount: 1 });
    const alice = await makeParticipant(quiz._id, "Alice");
    const db = mongoose.connection.db!;
    await db.command({
      collMod: "pulse_audit_events",
      validator: { type: { $eq: "reject-all" } },
      validationLevel: "strict",
    });
    const auditCreate = vi.spyOn(PulseAuditEvent, "create");
    try {
      const response = await hostAction(
        request(
          `/api/pulse/host/${quiz.id}/participants/${alice.doc.id}`,
          owner.key,
          { method: "PATCH", body: { action: "remove" } },
        ),
        {
          params: Promise.resolve({
            quizId: quiz.id,
            participantId: alice.doc.id,
          }),
        },
      );
      expect(response.status).toBe(500);
      expect(auditCreate).toHaveBeenCalledTimes(1);
      expect(
        (await PulseParticipant.findById(alice.doc._id).lean())?.state,
      ).toMatchObject({ registration: "registered", removed: false });
      expect(
        (await PulseQuiz.findById(quiz._id).lean())?.participantCount,
      ).toBe(1);
    } finally {
      await db.command({ collMod: "pulse_audit_events", validator: {} });
    }
  });

  it("enforces cross-quiz isolation, origin checks, and strict action validation", async () => {
    const owner = await makeUser("owner@iitg.ac.in");
    const quizA = await makeQuiz(owner);
    const quizB = await makeQuiz(owner);
    const alice = await makeParticipant(quizB._id, "Alice");

    expect(
      (
        await hostAction(
          request(
            `/api/pulse/host/${quizA.id}/participants/${alice.doc.id}`,
            owner.key,
            { method: "PATCH", body: { action: "block" } },
          ),
          {
            params: Promise.resolve({
              quizId: quizA.id,
              participantId: alice.doc.id,
            }),
          },
        )
      ).status,
    ).toBe(404);

    expect(
      (
        await hostAction(
          request(
            `/api/pulse/host/${quizB.id}/participants/${alice.doc.id}`,
            owner.key,
            {
              method: "PATCH",
              body: { action: "block" },
              requestOrigin: "https://evil.example",
            },
          ),
          {
            params: Promise.resolve({
              quizId: quizB.id,
              participantId: alice.doc.id,
            }),
          },
        )
      ).status,
    ).toBe(403);

    expect(
      (
        await hostAction(
          request(
            `/api/pulse/host/${quizB.id}/participants/${alice.doc.id}`,
            owner.key,
            { method: "PATCH", body: { action: "kick" } },
          ),
          {
            params: Promise.resolve({
              quizId: quizB.id,
              participantId: alice.doc.id,
            }),
          },
        )
      ).status,
    ).toBe(400);
  });
});
