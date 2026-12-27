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

import PulseParticipant from "@/models/PulseParticipant";
import PulseQuiz from "@/models/PulseQuiz";
import {
  clearTestMongo,
  startTestMongo,
  stopTestMongo,
} from "../utils/mongodb";

vi.mock("@/lib/auth", () => ({
  auth: { api: { getSession: async () => null } },
}));

type Identity = { iitgUserId: string; email: string; displayName: string };

const origin = "http://127.0.0.1:3000";
const roomCode = "A7K9P2";
const registrationFields = [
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
];
const answers = { team: "secret team answer", track: "Web" };

let POST: typeof import("@/app/api/pulse/room/[roomCode]/register/route").POST;
let GET: typeof import("@/app/api/pulse/room/[roomCode]/route").GET;
let participantAuth: typeof import("@/lib/pulse/participantAuth");

const user = (displayName = "Ansh"): Identity => ({
  iitgUserId: randomUUID(),
  email: `${randomUUID().slice(0, 8)}@iitg.ac.in`,
  displayName,
});

async function cookieFor(identity: Identity | null) {
  return identity
    ? `${participantAuth.participantCookie.name}=${await participantAuth.encodeParticipantSession(identity)}`
    : "";
}

async function register(
  identity: Identity | null,
  body: unknown = { answers },
  requestOrigin = origin,
) {
  const response = await POST(
    new NextRequest(`${origin}/api/pulse/room/${roomCode}/register`, {
      method: "POST",
      headers: {
        cookie: await cookieFor(identity),
        origin: requestOrigin,
        "content-type": "application/json",
      },
      body: JSON.stringify(body),
    }),
    { params: Promise.resolve({ roomCode }) },
  );
  expect(response.headers.get("cache-control")).toBe("no-store");
  const text = await response.text();
  return { status: response.status, body: JSON.parse(text), text };
}

async function lookup(identity: Identity) {
  const response = await GET(
    new NextRequest(`${origin}/api/pulse/room/${roomCode}?join=1`, {
      headers: { cookie: await cookieFor(identity) },
    }),
    { params: Promise.resolve({ roomCode }) },
  );
  return { status: response.status, body: await response.json() };
}

async function quiz(
  status = "lobby_open",
  {
    maxParticipants = 3,
    allowLateJoin = false,
    participantCount = 0,
  } = {},
) {
  const _id = new mongoose.Types.ObjectId();
  // Seed quiz states directly; lifecycle transitions are tested elsewhere.
  await PulseQuiz.collection.insertOne({
    _id,
    title: "Quiz",
    status,
    roomCode,
    participantCount,
    registration: {
      allowIITGAccounts: true,
      maxParticipants,
      allowLateJoin,
      fields: registrationFields,
    },
    schedule: { timezone: "Asia/Kolkata", scheduledAt: null },
    hostAssignments: [{ email: "host@iitg.ac.in" }],
  });
  return _id;
}

const countOf = async (id: mongoose.Types.ObjectId) =>
  (await PulseQuiz.collection.findOne({ _id: id }))?.participantCount;

describe("Pulse participant registration", () => {
  beforeAll(async () => {
    await startTestMongo();
    await Promise.all([PulseQuiz.init(), PulseParticipant.init()]);
    participantAuth = await import("@/lib/pulse/participantAuth");
    ({ POST } = await import("@/app/api/pulse/room/[roomCode]/register/route"));
    ({ GET } = await import("@/app/api/pulse/room/[roomCode]/route"));
  });
  afterEach(clearTestMongo);
  afterAll(stopTestMongo);

  it("registers an IITG user once and moves them to the lobby waiting state", async () => {
    const id = await quiz();
    const ansh = user();
    const result = await register(ansh);
    expect(result.status).toBe(200);
    expect(result.body.data).toEqual({
      visibleName: expect.stringMatching(/^Ansh#\d{4}$/),
      entry: "waiting",
      alreadyRegistered: false,
    });
    // Neither the email nor the answers are echoed back.
    expect(result.text).not.toContain(ansh.email);
    expect(result.text).not.toContain(answers.team);

    const stored = await PulseParticipant.findOne({ quizId: id }).lean();
    expect(stored).toMatchObject({
      identity: {
        type: "iitg",
        iitgUserId: ansh.iitgUserId,
        email: ansh.email,
        displayName: "Ansh",
        visibleName: result.body.data.visibleName,
      },
      registrationResponses: answers,
      state: { registration: "registered", removed: false, blocked: false },
      progress: { currentSlideId: null, completedSlideIds: [] },
      result: { score: 0, finalScore: null, finalRank: null },
    });
    expect(stored).not.toHaveProperty("identity.guestId");
    expect(stored).not.toHaveProperty("recovery");
    expect(await countOf(id)).toBe(1);

    expect((await lookup(ansh)).body.data).toMatchObject({
      entry: "waiting",
      visibleName: result.body.data.visibleName,
    });
  });

  it("returns the existing registration on retry without duplicating it", async () => {
    const id = await quiz();
    const ansh = user();
    const first = await register(ansh);
    const second = await register(ansh, { answers: { team: "changed" } });
    expect(second.body.data).toEqual({
      visibleName: first.body.data.visibleName,
      entry: "waiting",
      alreadyRegistered: true,
    });
    // Registration is final: the retry does not overwrite the answers.
    expect(
      (await PulseParticipant.findOne({ quizId: id }).lean())
        ?.registrationResponses,
    ).toEqual(answers);
    expect(await PulseParticipant.countDocuments({ quizId: id })).toBe(1);
    expect(await countOf(id)).toBe(1);
  });

  it("keeps concurrent retries from the same user to one registration", async () => {
    const id = await quiz("lobby_open", { maxParticipants: 50 });
    const ansh = user();
    const results = await Promise.all(
      Array.from({ length: 10 }, () => register(ansh)),
    );
    expect(results.every((result) => result.status === 200)).toBe(true);
    expect(new Set(results.map((r) => r.body.data.visibleName)).size).toBe(1);
    expect(
      results.filter((result) => !result.body.data.alreadyRegistered),
    ).toHaveLength(1);
    expect(await PulseParticipant.countDocuments({ quizId: id })).toBe(1);
    expect(await countOf(id)).toBe(1);
  });

  it("never exceeds capacity under concurrent registrations", async () => {
    const id = await quiz("lobby_open", { maxParticipants: 5 });
    const results = await Promise.all(
      Array.from({ length: 25 }, () => register(user())),
    );
    const accepted = results.filter((result) => result.status === 200);
    const rejected = results.filter((result) => result.status !== 200);
    expect(accepted).toHaveLength(5);
    expect(rejected).toHaveLength(20);
    for (const result of rejected)
      expect(result.body.error).toMatchObject({
        code: "CONFLICT",
        message: "This quiz is full",
      });
    expect(await PulseParticipant.countDocuments({ quizId: id })).toBe(5);
    expect(await countOf(id)).toBe(5);
  });

  it("rejects registration when full, before the lobby opens, and after going live without late join", async () => {
    await quiz("lobby_open", { maxParticipants: 1, participantCount: 1 });
    expect(await register(user())).toMatchObject({
      status: 409,
      body: { error: { message: "This quiz is full" } },
    });
    await clearTestMongo();

    for (const status of ["draft", "scheduled"]) {
      await quiz(status);
      expect(await register(user())).toMatchObject({
        status: 409,
        body: { error: { message: "Registration has not opened yet" } },
      });
      await clearTestMongo();
    }

    const live = await quiz("live");
    expect(await register(user())).toMatchObject({
      status: 409,
      body: {
        error: { message: "This quiz has started and registration is closed" },
      },
    });
    for (const status of ["paused", "completed", "cancelled"]) {
      await PulseQuiz.collection.updateOne({ _id: live }, { $set: { status } });
      expect((await register(user())).status).toBe(409);
    }
    expect(await PulseParticipant.countDocuments()).toBe(0);
    expect(await countOf(live)).toBe(0);
  });

  it("allows late joining once live only when enabled", async () => {
    const id = await quiz("live", { allowLateJoin: true });
    expect(await register(user())).toMatchObject({
      status: 200,
      body: { data: { entry: "live", alreadyRegistered: false } },
    });
    expect(await countOf(id)).toBe(1);
  });

  it("validates answers against the stored fields without echoing them", async () => {
    const id = await quiz();
    const ansh = user();
    const missing = await register(ansh, { answers: { track: "Web" } });
    expect(missing).toMatchObject({
      status: 400,
      body: { error: { code: "VALIDATION_ERROR", fields: { team: [expect.any(String)] } } },
    });
    const invalid = await register(ansh, {
      answers: { team: "ok", track: "secret-choice" },
    });
    expect(invalid).toMatchObject({
      status: 400,
      body: { error: { fields: { track: [expect.any(String)] } } },
    });
    const unknown = await register(ansh, {
      answers: { team: "ok", extra: "secret-extra" },
    });
    expect(unknown).toMatchObject({
      status: 400,
      body: { error: { fields: { extra: [expect.any(String)] } } },
    });
    for (const text of [missing.text, invalid.text, unknown.text]) {
      expect(text).not.toContain("secret-choice");
      expect(text).not.toContain("secret-extra");
      expect(text).not.toContain(ansh.email);
    }
    expect(await PulseParticipant.countDocuments()).toBe(0);
    expect(await countOf(id)).toBe(0);
  });

  it("gives duplicate display names distinct visible labels", async () => {
    await quiz();
    const [a, b] = await Promise.all([register(user()), register(user())]);
    expect(a.body.data.visibleName).toMatch(/^Ansh#\d{4}$/);
    expect(b.body.data.visibleName).toMatch(/^Ansh#\d{4}$/);
    expect(a.body.data.visibleName).not.toBe(b.body.data.visibleName);
  });

  it("lets a removed participant register again and rejects a blocked one", async () => {
    const id = await quiz();
    const ansh = user();
    const first = await register(ansh);
    // Simulate a Phase 3.5 host removal, which releases the seat.
    await PulseParticipant.updateOne(
      { quizId: id },
      { $set: { "state.removed": true } },
    );
    await PulseQuiz.collection.updateOne(
      { _id: id },
      { $inc: { participantCount: -1 } },
    );
    const again = await register(ansh, { answers: { team: "new team" } });
    expect(again.body.data).toEqual({
      visibleName: first.body.data.visibleName,
      entry: "waiting",
      alreadyRegistered: false,
    });
    expect(await PulseParticipant.findOne({ quizId: id }).lean()).toMatchObject(
      {
        registrationResponses: { team: "new team" },
        state: { removed: false, registration: "registered" },
      },
    );
    expect(await countOf(id)).toBe(1);

    await PulseParticipant.updateOne(
      { quizId: id },
      { $set: { "state.blocked": true, "state.removed": true } },
    );
    expect(await register(ansh)).toMatchObject({
      status: 403,
      body: { error: { code: "FORBIDDEN" } },
    });
    expect(await countOf(id)).toBe(1);
  });

  it("requires a participant session and an allowed origin", async () => {
    await quiz();
    expect(await register(null)).toMatchObject({
      status: 401,
      body: { error: { code: "UNAUTHENTICATED" } },
    });
    expect(
      await register(user(), { answers }, "https://evil.example"),
    ).toMatchObject({ status: 403 });
    expect(await PulseParticipant.countDocuments()).toBe(0);
  });
});
