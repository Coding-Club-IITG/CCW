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

import PulseQuiz from "@/models/PulseQuiz";
import {
  clearTestMongo,
  startTestMongo,
  stopTestMongo,
} from "../utils/mongodb";

vi.mock("@/lib/auth", () => ({
  auth: { api: { getSession: async () => null } },
}));

const identity = {
  iitgUserId: randomUUID(),
  email: "student@iitg.ac.in",
  displayName: "Student",
};
const origin = "http://127.0.0.1:3000";
let GET: typeof import("@/app/api/pulse/room/[roomCode]/route").GET;
let participantAuth: typeof import("@/lib/pulse/participantAuth");

async function lookup(code = "A7K9P2", joining = true, signedIn = true) {
  const cookie = signedIn
    ? `${participantAuth.participantCookie.name}=${await participantAuth.encodeParticipantSession(identity)}`
    : "";
  const response = await GET(
    new NextRequest(
      `${origin}/api/pulse/room/${code}${joining ? "?join=1" : ""}`,
      { headers: { cookie } },
    ),
    { params: Promise.resolve({ roomCode: code }) },
  );
  expect(response.headers.get("cache-control")).toBe("no-store");
  return { status: response.status, body: await response.json() };
}

async function quiz(status = "lobby_open", count = 0) {
  const _id = new mongoose.Types.ObjectId();
  // Seed existing quiz states directly; lifecycle transitions are tested elsewhere.
  await PulseQuiz.collection.insertOne({
    _id,
    title: "Quiz",
    status,
    roomCode: "A7K9P2",
    participantCount: count,
    registration: { maxParticipants: 2, allowLateJoin: false },
    schedule: {
      timezone: "Asia/Kolkata",
      scheduledAt: new Date("2026-12-20T12:00:00Z"),
    },
    hostAssignments: [{ email: "private@iitg.ac.in" }],
  });
  return _id;
}

async function participant(
  quizId: mongoose.Types.ObjectId,
  state: Record<string, unknown>,
) {
  await mongoose.connection.db!.collection("pulse_participants").insertOne({
    quizId,
    identity,
    state,
    registrationResponses: { private: "private answer" },
  });
}

describe("Pulse room lookup", () => {
  beforeAll(async () => {
    await startTestMongo();
    await PulseQuiz.init();
    participantAuth = await import("@/lib/pulse/participantAuth");
    ({ GET } = await import("@/app/api/pulse/room/[roomCode]/route"));
  });
  afterEach(clearTestMongo);
  afterAll(stopTestMongo);

  it("keeps the pre-lobby projection public and requires sign-in for joining", async () => {
    await quiz("scheduled");
    const publicView = await lookup("a7k9p2", false, false);
    expect(publicView.body.data).toEqual({
      title: "Quiz",
      roomCode: "A7K9P2",
      status: "scheduled",
      scheduledAt: "2026-12-20T12:00:00.000Z",
      timezone: "Asia/Kolkata",
      entry: "pre_lobby",
    });
    expect(await lookup("A7K9P2", true, false)).toMatchObject({ status: 401 });
  });

  it("does not expose active room state anonymously or distinguish invalid codes", async () => {
    await quiz();
    expect(await lookup("A7K9P2", false, false)).toMatchObject({
      status: 404,
      body: { error: { message: "Invalid room code" } },
    });
    for (const code of ["ABC", "B7K9P2"])
      expect(await lookup(code)).toMatchObject({
        status: 404,
        body: { error: { message: "Invalid room code" } },
      });
  });

  it("reports full capacity and permits an existing registration to return", async () => {
    const id = await quiz("lobby_open", 2);
    expect(await lookup()).toMatchObject({
      status: 409,
      body: { error: { message: "This quiz is full" } },
    });
    await participant(id, {
      registration: "registered",
      blocked: false,
      removed: false,
    });
    const result = await lookup();
    expect(result.body.data).toEqual({
      title: "Quiz",
      roomCode: "A7K9P2",
      status: "lobby_open",
      scheduledAt: null,
      timezone: "Asia/Kolkata",
      entry: "waiting",
    });
  });

  it("checks the participant's own durable block before returning state", async () => {
    const id = await quiz("live");
    await participant(id, {
      registration: "registered",
      blocked: true,
      removed: true,
    });
    expect(await lookup()).toMatchObject({
      status: 403,
      body: { error: { message: "You have been blocked from this quiz" } },
    });
  });

  it("reports the ended message", async () => {
    await quiz("completed");
    expect(await lookup()).toMatchObject({
      status: 409,
      body: { error: { message: "This quiz has ended" } },
    });
  });

  it("rate limits room guessing and returns Retry-After", async () => {
    const responses = await Promise.all(
      Array.from({ length: 35 }, () => lookup("B7K9P2")),
    );
    expect(responses.some((response) => response.status === 429)).toBe(true);
    expect(
      responses.every((response) => [404, 429].includes(response.status)),
    ).toBe(true);
    const cookie = `${participantAuth.participantCookie.name}=${await participantAuth.encodeParticipantSession(identity)}`;
    const response = await GET(
      new NextRequest(`${origin}/api/pulse/room/B7K9P2?join=1`, {
        headers: { cookie },
      }),
      { params: Promise.resolve({ roomCode: "B7K9P2" }) },
    );
    expect(response.status).toBe(429);
    expect(response.headers.get("Retry-After")).toBe("60");
  });
});
