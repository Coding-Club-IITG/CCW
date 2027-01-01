import mongoose from "mongoose";
import {
  afterAll,
  beforeAll,
  beforeEach,
  describe,
  expect,
  it,
  vi,
} from "vitest";
import { interviewOrganizer } from "@/lib/access/interviews";
import { CURRENT_TENURE, PROJECT_MODULES } from "@/lib/constants";
import {
  claimSchema,
  shiftSlots,
  updateSchema,
  windowPeriods,
  type Edit,
} from "@/lib/interviews/calendar";
import { rosterCsv } from "@/lib/interviews/roster";
import {
  bookSlot,
  createLink,
  editLink,
  listLinks,
  listMyInterviews,
  participantView,
  publishedLink,
  readOrganizer,
} from "@/lib/interviews/store";
import type { CampusIdentity } from "@/lib/auth/institute";
import type { OrganizerView, Slot } from "@/lib/interviews/types";
import { formatDateTimeInput } from "@/lib/shared/dates";
import AuditLog from "@/models/AuditLog";
import InterviewLink from "@/models/InterviewLink";
import {
  startTestMongo,
  stopTestMongo,
  clearTestMongo,
} from "../utils/mongodb";

const mock = vi.hoisted(() => ({
  email: "student@iitg.ac.in",
  tenant: "test-tenant-id",
  valid: true,
  cookies: new Map<string, string>(),
}));
vi.mock("next/headers", () => ({
  headers: async () => new Headers(),
  cookies: async () => ({
    get: (key: string) => ({ value: mock.cookies.get(key) }),
    set: (key: string, value: string) => mock.cookies.set(key, value),
  }),
}));
vi.mock("better-auth/social-providers", async (importOriginal) => {
  const actual =
    await importOriginal<typeof import("better-auth/social-providers")>();
  return {
    ...actual,
    microsoft: (options: Parameters<typeof actual.microsoft>[0]) => ({
      ...actual.microsoft(options),
      validateAuthorizationCode: async () => ({ idToken: "mock-token" }),
      getUserInfo: async () => ({
        user: { email: mock.email, name: "Student (IITG)" },
        data: { tid: mock.tenant, sub: "verified-student" },
      }),
    }),
  };
});
vi.mock("better-auth/oauth2", async (importOriginal) => ({
  ...(await importOriginal<typeof import("better-auth/oauth2")>()),
  verifyProviderIdToken: async () => mock.valid,
}));
const user = {
  id: "organizer",
  name: "Organizer",
  access: "Head",
  managedModules: '["Design"]',
};
const head = interviewOrganizer(user)!;
const admin = interviewOrganizer({ ...user, access: "Admin" })!;
function seniorCoordinator(id: string, module = "Design") {
  return interviewOrganizer({
    id,
    name: "Senior Coordinator",
    access: "Member",
    tenure: CURRENT_TENURE,
    roles: [{ module, position: "Senior Coordinator" }],
  })!;
}
const student: CampusIdentity = {
  tenant: "tenant",
  subject: "student",
  email: "student@iitg.ac.in",
  name: "Student (IITG)",
};
const other = { ...student, subject: "other", email: "other@iitg.ac.in" };
const friday = windowPeriods(
  new Date("2099-01-02T09:00+05:30"),
  new Date("2099-01-02T10:10+05:30"),
  20,
  5,
);
const sunday = windowPeriods(
  new Date("2099-01-04T11:00+05:30"),
  new Date("2099-01-04T12:00+05:30"),
  25,
  10,
);
const settings = {
  kind: "settings" as const,
  freeze: "2099-01-01T00:00:00.000Z",
  note: "Read [instructions](https://example.org).",
};
const schedule: Edit = {
  kind: "schedule",
  add: [...friday, ...sunday],
  remove: [],
  move: [],
};
const claim = (slot: Slot) =>
  claimSchema.parse({
    ...slot,
    name: "श्रेया दास",
    phone: "+919876543210",
    branch: "CSE",
  });
const cancellation = (slot: OrganizerView["slots"][number]) => ({
  kind: "cancelBooking" as const,
  id: slot.id,
  bookingId: slot.booking!.bookingId,
});
async function change(view: OrganizerView, edit: Edit) {
  return editLink(admin, view.id, view.revision, edit);
}
async function fixture() {
  const { id } = await createLink(head, {
    title: "Selection interviews",
    scope: "Design",
  });
  let view = await readOrganizer(head, id);
  view = await change(view, schedule);
  view = await change(view, settings);
  return change(view, { kind: "publish" });
}

describe("interview scheduler", () => {
  beforeAll(async () => {
    await startTestMongo();
    await Promise.all([InterviewLink.init(), AuditLog.init()]);
  });
  beforeEach(async () => {
    await clearTestMongo();
    mock.cookies.clear();
    mock.valid = true;
    mock.email = "student@iitg.ac.in";
    mock.tenant = "test-tenant-id";
  });
  afterAll(stopTestMongo);

  it("scopes organizer reads and writes and validates publication across dates", async () => {
    for (const access of ["Member", "Core Team", ""])
      expect(interviewOrganizer({ ...user, access })).toBeNull();
    expect(interviewOrganizer()).toBeNull();
    expect(admin.scopes).toEqual(PROJECT_MODULES);
    const { id } = await createLink(admin, {
      scope: "General",
      title: "General",
    });
    await expect(readOrganizer(head, id)).rejects.toMatchObject({
      detail: { code: "NOT_FOUND" },
    });
    await expect(
      createLink(head, { scope: "General", title: "Other" }),
    ).rejects.toThrow();
    expect(await listLinks(head)).toEqual([]);
    const draft = await readOrganizer(admin, id);
    expect(await rosterCsv(draft).trim().split("\r\n")).toHaveLength(1);
    await expect(publishedLink(draft.token)).rejects.toThrow();
    await expect(change(draft, { kind: "publish" })).rejects.toThrow(/slot/);
    expect(friday.map((s) => formatDateTimeInput(s.start).slice(11))).toEqual([
      "09:00",
      "09:25",
      "09:50",
    ]);
    const first = await fixture(),
      second = await fixture();
    expect(first.token).not.toBe(second.token);
    expect(await listLinks(head)).toHaveLength(2);
    await expect(
      change(first, { ...settings, freeze: first.slots[0].start }),
    ).rejects.toThrow(/before/);
    await expect(
      change(first, { ...schedule, add: [friday[0]] }),
    ).rejects.toThrow(/overlap/);
    const peer = interviewOrganizer({ ...user, id: "second-head" })!;
    expect((await readOrganizer(peer, first.id)).slots).toHaveLength(5);
    await expect(editLink(peer, id, 0, settings)).rejects.toThrow();
    expect(
      claimSchema.safeParse({ ...claim(first.slots[0]), branch: "unknown" })
        .success,
    ).toBe(false);
    expect(
      claimSchema.safeParse({ ...claim(first.slots[0]), name: student.name })
        .success,
    ).toBe(false);
  });

  it("shares coordinator schedules only within the module and with its Heads and Admins", async () => {
    const coordinator = seniorCoordinator("first");
    const peer = seniorCoordinator("second");
    const otherModule = seniorCoordinator("third", "Cybersecurity");
    for (const scope of ["General", "Cybersecurity"] as const)
      await expect(
        createLink(coordinator, { title: "Out of scope", scope }),
      ).rejects.toMatchObject({ detail: { code: "NOT_FOUND" } });

    const { id } = await createLink(coordinator, {
      title: "Design interviews",
      scope: "Design",
    });
    await editLink(coordinator, id, 0, schedule);
    await editLink(peer, id, 1, settings);
    const published = await editLink(coordinator, id, 2, { kind: "publish" });
    expect(published.coordinatorVisible).toBe(true);
    await bookSlot(published.token, student, claim(published.slots[0]));
    for (const viewer of [coordinator, peer, head, admin]) {
      expect(await listLinks(viewer)).toEqual([
        expect.objectContaining({ id }),
      ]);
      expect(rosterCsv(await readOrganizer(viewer, id))).toContain(
        student.email,
      );
    }
    expect(await listLinks(otherModule)).toEqual([]);
    await expect(readOrganizer(otherModule, id)).rejects.toMatchObject({
      detail: { code: "NOT_FOUND" },
    });
    await expect(editLink(otherModule, id, 3, settings)).rejects.toMatchObject({
      detail: { code: "NOT_FOUND" },
    });
    await editLink(head, id, 3, { kind: "archive" });
    expect((await readOrganizer(peer, id)).state).toBe("archived");
  });

  it("hides Head and Admin links even with a known ID in the same module", async () => {
    const coordinator = seniorCoordinator("organizer");
    const published = await fixture();
    const draft = await createLink(admin, { title: "Admin", scope: "Design" });
    expect(await listLinks(coordinator)).toEqual([]);
    for (const { id } of [published, draft]) {
      const view = await readOrganizer(head, id);
      expect(view.coordinatorVisible).toBe(false);
      await expect(readOrganizer(coordinator, id)).rejects.toMatchObject({
        detail: { code: "NOT_FOUND" },
      });
      await expect(
        editLink(coordinator, id, view.revision, settings),
      ).rejects.toMatchObject({ detail: { code: "NOT_FOUND" } });
      expect(await readOrganizer(admin, id)).toEqual(view);
    }
  });

  it("rolls back a privileged change when MongoDB rejects its audit entry", async () => {
    const view = await fixture();
    const invalidActor = { ...head, actor: { ...head.actor, userId: "" } };
    await expect(
      editLink(invalidActor, view.id, view.revision, {
        ...settings,
        note: "unsaved",
      }),
    ).rejects.toThrow();
    expect(await readOrganizer(head, view.id)).toEqual(view);
  });

  it("removes only the confirmed booking, audits it and leaves the slot bookable", async () => {
    const view = await fixture();
    const separate = await fixture();
    const [a, b] = view.slots;
    await bookSlot(view.token, student, claim(a));
    await bookSlot(view.token, other, claim(b));
    await bookSlot(separate.token, student, claim(separate.slots[0]));
    const booked = await readOrganizer(head, view.id);
    const removal = cancellation(booked.slots[0]);
    const { edit, revision } = updateSchema.parse({
      revision: booked.revision,
      edit: removal,
    });
    const saved = await editLink(head, view.id, revision, edit);
    expect(saved).toEqual({
      ...booked,
      revision: revision + 1,
      slots: [a, ...booked.slots.slice(1)],
    });
    expect(await readOrganizer(head, view.id)).toEqual(saved);
    expect(rosterCsv(saved)).not.toContain(student.email);
    expect(rosterCsv(saved)).toContain(other.email);
    expect(await listMyInterviews(student)).toEqual([
      expect.objectContaining({ token: separate.token }),
    ]);
    const event = await AuditLog.findOne({
      operation: "interviews.cancelBooking",
    }).lean();
    expect(event).toMatchObject({
      actor: { userId: head.actor.userId },
      target: { id: view.id },
      before: { slotId: a.id, booked: true },
      after: { slotId: a.id, booked: false },
    });
    for (const value of [
      removal.bookingId,
      view.token,
      student.email,
      claim(a).phone,
    ])
      expect(JSON.stringify(event)).not.toContain(value);
    await expect(change(saved, edit)).rejects.toThrow(/booking changed/);
    const rebooked = await bookSlot(view.token, student, claim(a));
    expect(rebooked.slots[0].status).toBe("Your interview");
  });

  it("rejects a stale removal after another student takes the same slot", async () => {
    const view = await fixture();
    const [a, b] = view.slots;
    await bookSlot(view.token, student, claim(a));
    const booked = await readOrganizer(head, view.id);
    const edit = cancellation(booked.slots[0]);
    await bookSlot(view.token, student, claim(b));
    await bookSlot(view.token, other, claim(a));
    const latest = await readOrganizer(head, view.id);
    expect(latest.revision).toBe(booked.revision);
    await expect(change(booked, edit)).rejects.toMatchObject({
      detail: { code: "CONFLICT" },
    });
    expect(await readOrganizer(head, view.id)).toEqual(latest);
  });

  it("enforces organizer scope and rolls back removal if the audit fails", async () => {
    const view = await fixture();
    await bookSlot(view.token, student, claim(view.slots[0]));
    const booked = await readOrganizer(head, view.id);
    const edit = cancellation(booked.slots[0]);
    await expect(
      editLink(seniorCoordinator("sc"), view.id, view.revision, edit),
    ).rejects.toMatchObject({ detail: { code: "NOT_FOUND" } });
    const invalidActor = { ...head, actor: { ...head.actor, userId: "" } };
    await expect(
      editLink(invalidActor, view.id, view.revision, edit),
    ).rejects.toThrow();
    expect(await readOrganizer(head, view.id)).toEqual(booked);
    expect(
      await AuditLog.countDocuments({ operation: "interviews.cancelBooking" }),
    ).toBe(0);
  });

  it("protects evaluated, started and archived interviews, even with the correct booking ID", async () => {
    let view = await fixture();
    await bookSlot(view.token, student, claim(view.slots[0]));
    await bookSlot(view.token, other, claim(view.slots[1]));
    view = await readOrganizer(head, view.id);
    const a = cancellation(view.slots[0]);
    const b = cancellation(view.slots[1]);
    view = await change(view, {
      ...a,
      kind: "evaluate",
      score: 0,
      decision: "Pending",
    });
    view = await change(view, {
      ...b,
      kind: "evaluate",
      score: null,
      decision: "Accepted",
    });
    for (const edit of [a, b])
      await expect(change(view, edit)).rejects.toThrow(/unscored/);
    view = await change(view, {
      ...b,
      kind: "evaluate",
      score: null,
      decision: "Pending",
    });
    const clock = vi
      .spyOn(Date, "now")
      .mockReturnValue(Date.parse(view.slots[1].start));
    try {
      await expect(change(view, b)).rejects.toThrow(/upcoming/);
    } finally {
      clock.mockRestore();
    }
    view = await change(view, { kind: "archive" });
    await expect(change(view, b)).rejects.toThrow(/archived/);
    expect(await readOrganizer(head, view.id)).toEqual(view);
  });

  it("allows removing a future booking after the deadline without reopening booking", async () => {
    const view = await fixture();
    const slot = view.slots[0];
    await bookSlot(view.token, student, claim(slot));
    const closed = await change(view, {
      ...settings,
      freeze: new Date(Date.now() - 1000).toISOString(),
    });
    const saved = await change(closed, cancellation(closed.slots[0]));
    expect(saved.slots[0]).toEqual(slot);
    expect(saved.freeze).toBe(closed.freeze);
    await expect(bookSlot(view.token, other, claim(slot))).rejects.toThrow(
      /closed/,
    );
  });

  it("keeps one booking across concurrent requests from the same institute identity", async () => {
    const view = await fixture();
    const requests = [view.slots[0], view.slots.at(-1)!].map((slot) =>
      bookSlot(view.token, student, claim(slot)),
    );
    await Promise.all(requests);
    const saved = await readOrganizer(admin, view.id);
    expect(saved.slots.filter((slot) => slot.booking)).toHaveLength(1);
    expect(rosterCsv(saved).trim().split("\r\n")).toHaveLength(2);
  });

  it("keeps races, stale confirmations, switches, and group moves atomic", async () => {
    let view = await fixture();
    const [a, b, c, d] = view.slots;
    const race = await Promise.allSettled(
      [student, other].map((w) => bookSlot(view.token, w, claim(a))),
    );
    expect(race.filter((r) => r.status === "fulfilled")).toHaveLength(1);
    const [winner, loser] =
      race[0].status === "fulfilled" ? [student, other] : [other, student];
    await bookSlot(view.token, loser, claim(b));
    await expect(bookSlot(view.token, loser, claim(a))).rejects.toThrow(
      /booked/,
    );
    view = await change(view, {
      kind: "schedule",
      add: [],
      remove: [],
      move: shiftSlots([c, d], 5),
    });
    await expect(
      editLink(head, view.id, view.revision - 1, schedule),
    ).rejects.toThrow(/organizer/);
    await expect(bookSlot(view.token, loser, claim(d))).rejects.toThrow(
      /time changed/,
    );
    let participant = participantView(await publishedLink(view.token), loser);
    expect(
      participant.slots.find((s) => s.status === "Your interview")?.id,
    ).toBe(b.id);
    const saved = view.slots.find((s) => s.id === b.id)!.booking!;
    view = await change(view, {
      kind: "evaluate",
      id: b.id,
      bookingId: saved.bookingId,
      score: 0,
      decision: "Accepted",
    });
    participant = await bookSlot(
      view.token,
      loser,
      claim(view.slots.find((s) => s.id === d.id)!),
    );
    expect(
      participant.slots.filter((s) => s.status === "Your interview"),
    ).toHaveLength(1);
    expect(participant.slots.find((s) => s.id === b.id)?.status).toBe("Open");
    expect(JSON.stringify(participant)).not.toMatch(
      /score|decision|Accepted|bookingId|subject/,
    );
    expect(JSON.stringify(participant)).not.toContain(winner.email);
    view = await change(view, {
      ...settings,
      freeze: new Date(Date.now() - 1000).toISOString(),
      note: "Updated **meeting**.",
    });
    await expect(bookSlot(view.token, student, claim(c))).rejects.toThrow(
      /closed/,
    );
    const moved = shiftSlots([view.slots.find((s) => s.id === d.id)!], 24 * 60);
    view = await change(view, {
      kind: "schedule",
      add: [],
      remove: [],
      move: moved,
    });
    const csv = rosterCsv(view);
    expect(csv.trim().split("\r\n")).toHaveLength(3);
    expect(csv).toContain('"2099-01-05"');
    expect(csv).toContain('"0","Accepted"');
    expect(csv).toContain('"","Pending"');
    expect(csv).toContain(`"'+919876543210"`);
    const confirmation = participantView(
      await publishedLink(view.token),
      loser,
    );
    expect(confirmation.note).toBe("Updated **meeting**.");
    expect(
      confirmation.slots.find((s) => s.status === "Your interview")?.start,
    ).toBe(moved[0].start);
    view = await change(view, { kind: "archive" });
    await expect(publishedLink(view.token)).rejects.toThrow(/not found/);
    view = await change(view, {
      kind: "evaluate",
      id: d.id,
      bookingId: saved.bookingId,
      score: 8,
      decision: "Rejected",
    });
    expect(rosterCsv(view)).toContain('"8","Rejected"');
    expect(
      JSON.stringify(await AuditLog.find({ category: "interviews" }).lean()),
    ).not.toMatch(/iitg\.ac\.in|9876543210/);
    expect(JSON.stringify(await AuditLog.find().lean())).not.toContain(
      view.token,
    );
  });

  it("lists only the student's own published bookings, sorted by the booked start", async () => {
    const later = await fixture();
    const earlier = await fixture();
    const archived = await fixture();
    await bookSlot(later.token, student, claim(later.slots[3]));
    await bookSlot(earlier.token, student, claim(earlier.slots[0]));
    await bookSlot(earlier.token, other, claim(earlier.slots[1]));
    await bookSlot(archived.token, student, claim(archived.slots[0]));
    await change(await readOrganizer(admin, archived.id), { kind: "archive" });
    expect(
      await listMyInterviews({ ...student, tenant: "another-tenant" }),
    ).toEqual([]);
    expect(
      await listMyInterviews({ ...student, email: "new@iitg.ac.in" }),
    ).toEqual(
      (
        [
          [earlier, earlier.slots[0]],
          [later, later.slots[3]],
        ] as const
      ).map(([link, slot]) => {
        return {
          token: link.token,
          title: link.title,
          scope: link.scope,
          start: slot.start,
          end: slot.end,
        };
      }),
    );
  });

  it("authenticates first-time IITG candidates through the dedicated callback", async () => {
    const { beginSignIn, finishSignIn, campusIdentity } =
      await import("@/lib/campus/auth");
    const { GET, POST } =
      await import("@/app/(campus)/interviews/[token]/booking/route");
    const { auth } = await import("@/lib/auth/server");
    let view = await fixture();
    const ctx = { params: Promise.resolve({ token: view.token }) };
    const request = new Request("http://localhost/interviews/example/booking");
    expect((await GET(request, ctx)).status).toBe(401);
    async function start(path = "/interviews/" + view.token) {
      const began = await beginSignIn(path);
      const location = new URL(began.headers.get("location")!);
      expect(location.searchParams.get("code_challenge_method")).toBe("S256");
      const cookie = began.cookies.get("ccw-campus-sign-in")!;
      expect(cookie.path).toBe("/api/campus-auth");
      expect(new URL(location.searchParams.get("redirect_uri")!).pathname).toBe(
        "/api/campus-auth/callback",
      );
      mock.cookies.set(cookie.name, cookie.value);
      return new URLSearchParams({
        state: location.searchParams.get("state")!,
        code: "mock-code",
      });
    }
    await expect(beginSignIn("https://example.org")).rejects.toThrow(
      /destination/,
    );
    await expect(beginSignIn("/admin/interviews")).rejects.toThrow(
      /destination/,
    );
    const fromIndex = await finishSignIn(await start("/interviews"));
    expect(new URL(fromIndex.headers.get("location")!).pathname).toBe(
      "/interviews",
    );
    expect(fromIndex.cookies.get("ccw-campus")?.path).toBe("/");
    const wrongState = await start();
    wrongState.set("state", "unrelated-flow");
    await expect(finishSignIn(wrongState)).rejects.toThrow(/expired/);
    for (const [email, tenant, valid] of [
      ["x@gmail.com", "test-tenant-id", true],
      ["student@iitg.ac.in", "other", true],
      ["student@iitg.ac.in", "test-tenant-id", false],
    ] as const) {
      Object.assign(mock, { email, tenant, valid });
      const res = await finishSignIn(await start());
      expect(res.cookies.get("ccw-campus")).toBeUndefined();
    }
    Object.assign(mock, {
      email: "student@iitg.ac.in",
      tenant: "test-tenant-id",
      valid: true,
    });
    const response = await finishSignIn(await start());
    expect(response.headers.get("location")).toContain(
      "/interviews/" + view.token,
    );
    const cookie = response.cookies.get("ccw-campus")!;
    expect(cookie).toMatchObject({ httpOnly: true, path: "/" });
    mock.cookies.set(cookie.name, "invalid-cookie");
    expect(await campusIdentity()).toBeNull();
    mock.cookies.set(cookie.name, cookie.value);
    expect(await campusIdentity()).toMatchObject({
      name: "Student (IITG)",
      email: mock.email,
    });
    expect(
      await auth.api.getSession({
        headers: new Headers({ cookie: cookie.name + "=" + cookie.value }),
      }),
    ).toBeNull();
    expect(
      await mongoose.connection.db!.collection("users").countDocuments(),
    ).toBe(0);
    const booked = await POST(
      new Request(request, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(claim(view.slots[0])),
      }),
      ctx,
    );
    expect(booked.status).toBe(200);
    expect(booked.headers.get("cache-control")).toBe("private, no-store");
    const pending = await start();
    view = await change(view, { kind: "archive" });
    await expect(finishSignIn(pending)).rejects.toThrow(/not found/);
    expect((await GET(request, ctx)).status).toBe(404);
    expect((await POST(request, ctx)).status).toBe(404);
  });
});
