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

import { GET as next } from "@/app/(public)/webring/next/[handle]/route";
import { GET as prev } from "@/app/(public)/webring/prev/[handle]/route";
import { GET as random } from "@/app/(public)/webring/rand/route";
import {
  leaveWebring,
  reviewWebring,
  submitWebring,
} from "@/lib/actions/webring";
import { checkWebring } from "@/lib/jobs/webring";
import { roster } from "@/lib/webring/queries";
import { neighborStep, reachableSites } from "@/lib/webring/ring";

import AuditLog from "@/models/AuditLog";
import Notification from "@/models/Notification";
import User from "@/models/User";
import WebringCounter from "@/models/WebringCounter";
import WebringEntry from "@/models/WebringEntry";
import WebringRequest from "@/models/WebringRequest";

import {
  startTestMongo,
  clearTestMongo,
  stopTestMongo,
} from "../utils/mongodb";

const { getSession, checkWebsite, addBulk } = vi.hoisted(() => ({
  getSession: vi.fn(),
  checkWebsite: vi.fn(),
  addBulk: vi.fn(),
}));
vi.mock("@/lib/auth/server", () => ({ auth: { api: { getSession } } }));
vi.mock("next/cache", () => ({ revalidatePath: vi.fn() }));
vi.mock("next/headers", () => ({ headers: async () => new Headers() }));
vi.mock("@/lib/webring/reachability", () => ({ checkWebsite }));
vi.mock("@/lib/notifications/push/config", () => ({ webPushConfigured: true }));
vi.mock("@/lib/notifications/push/queue", () => ({
  pushNotificationQueue: { addBulk },
  PUSH_JOB_NAME: "deliver_notification",
}));

const id = () => String(new mongoose.Types.ObjectId());
const head = id(),
  alice = id(),
  bob = id(),
  carol = id();
const login = (owner: string, access = "Member") =>
  getSession.mockResolvedValue({ user: { id: owner, access, name: "Member" } });
const site = (handle: string) => ({
  handle,
  url: "https://example.org/" + handle,
});
async function submit(owner: string, handle: string, url = site(handle).url) {
  login(owner);
  expect(await submitWebring({ handle, url })).toEqual({
    ok: true,
    data: null,
  });
  return String(
    (
      await WebringRequest.findOne({
        ownerId: owner,
        status: "pending",
      }).orFail()
    )._id,
  );
}
async function approve(requestId: string) {
  login(head, "Head");
  expect(await reviewWebring({ id: requestId, decision: "approve" })).toEqual({
    ok: true,
    data: null,
  });
}
const request = new Request("https://codingclub.in/webring");
async function destination(handle?: string, forward = true) {
  const response = handle
    ? await (forward ? next : prev)(request, {
        params: Promise.resolve({ handle }),
      })
    : await random(request);
  expect(response.status).toBe(307);
  expect(response.headers.get("Cache-Control")).toBe("no-store");
  return response.headers.get("Location");
}
const day = (n: number) => new Date(Date.UTC(2026, 5, n, 0));
describe("webring", () => {
  beforeAll(async () => {
    await startTestMongo();
    await Promise.all([
      WebringEntry.init(),
      WebringRequest.init(),
      WebringCounter.init(),
      AuditLog.init(),
      User.init(),
      Notification.init(),
    ]);
  });
  afterEach(async () => {
    await clearTestMongo();
    getSession.mockReset();
    checkWebsite.mockReset();
  });
  afterAll(stopTestMongo);

  it("derives ownership, protects decisions and retains the original rejected request", async () => {
    expect(await submitWebring(site("test"))).toMatchObject({
      ok: false,
      error: { code: "UNAUTHENTICATED" },
    });
    login(alice);
    for (const value of [
      { ...site("test"), ownerId: bob },
      site("../test"),
      { ...site("test"), url: "file:///tmp/site" },
    ]) {
      expect(await submitWebring(value)).toMatchObject({
        ok: false,
        error: { code: "VALIDATION_ERROR" },
      });
    }
    const first = await submit(alice, "first");
    expect((await submitWebring(site("second"))).ok).toBe(false);
    login(bob, "Core Team");
    expect((await submitWebring(site("FIRST"))).ok).toBe(false);
    expect(
      await reviewWebring({ id: first, decision: "approve" }),
    ).toMatchObject({ ok: false, error: { code: "FORBIDDEN" } });
    login(head, "Admin");
    expect(
      (await reviewWebring({ id: first, decision: "reject", reason: "  " })).ok,
    ).toBe(false);
    const tampered = {
      id: first,
      decision: "approve" as const,
      handle: "renamed",
    };
    expect((await reviewWebring(tampered)).ok).toBe(false);
    expect(
      (
        await reviewWebring({
          id: first,
          decision: "reject",
          reason: " Missing Next ",
        })
      ).ok,
    ).toBe(true);
    expect(await WebringRequest.findById(first).lean()).toMatchObject({
      ...site("first"),
      status: "rejected",
      reason: "Missing Next",
    });
    await submit(bob, "first");
    await approve(await submit(alice, "second"));
    expect(await AuditLog.countDocuments({ category: "webring" })).toBe(2);
    expect(checkWebsite).not.toHaveBeenCalled();
  });

  it("allocates a single position and audit event per concurrent publication", async () => {
    const a = await submit(alice, "a"),
      b = await submit(bob, "b");
    await Promise.all([approve(a), approve(b), approve(a)]);
    expect(
      (await WebringEntry.find().sort({ position: 1 })).map(
        (entry) => entry.position,
      ),
    ).toEqual([1, 2]);
    expect(await AuditLog.countDocuments()).toBe(2);
    const initial = await roster();
    const update = await submit(alice, "a", "https://new.example.org/");
    expect(await roster()).toEqual(initial);
    login(head, "Admin");
    expect(
      (
        await reviewWebring({
          id: update,
          decision: "reject",
          reason: "Missing links",
        })
      ).ok,
    ).toBe(true);
    expect(await roster()).toEqual(initial);
    await approve(await submit(alice, "a", "https://new.example.org/"));
    expect((await roster()).map((item) => item.handle)).toEqual(
      initial.map((item) => item.handle),
    );
    expect(await destination("b")).toBe("https://new.example.org/");
  });

  it("wraps in approval order, with zero, one, two and three sites and optional profiles", async () => {
    expect(await destination()).toBe("/webring");
    for (const forward of [true, false])
      expect(await destination("unknown", forward)).toBe("/webring?missing=1");
    await User.create({
      _id: alice,
      name: "Alum",
      tenure: "2018-19",
      pizza_count: 2,
      bio: "Hello",
    });
    const b = await submit(bob, "b");
    await approve(await submit(alice, "a"));
    expect((await roster(true))[0].profile).toMatchObject({
      name: "Alum",
      pizza_count: 2,
    });
    for (const forward of [true, false])
      expect(await destination("a", forward)).toBe(site("a").url);
    expect(await destination()).toBe(site("a").url);
    await approve(b);
    for (const forward of [true, false])
      expect(await destination("a", forward)).toBe(site("b").url);
    await approve(await submit(carol, "c"));
    const sites = await roster(true);
    expect(sites.map((item) => item.handle)).toEqual(["a", "b", "c"]);
    expect(await destination("a", false)).toBe(site("c").url);
    expect(await destination("c")).toBe(site("a").url);
    for (const [index, item] of sites.entries()) {
      for (const direction of [1, -1] as const) {
        const step = neighborStep(sites, index, direction);
        expect(step).toBe(direction);
        expect(await destination(item.handle, direction === 1)).toBe(
          sites[(index + step + 3) % 3].url,
        );
      }
    }
    expect(sites.map((item) => item.url)).toContain(await destination());
  });

  it("limits the dial and its shuffle to reachable sites while retaining directory order and the homepage grace period", async () => {
    await approve(await submit(alice, "a"));
    await approve(await submit(bob, "b"));
    await approve(await submit(carol, "c"));
    const shuffle = new Request(
      "https://codingclub.in/webring/rand?reachable=1",
    );
    expect((await random(shuffle)).headers.get("Location")).toBe("/webring");
    await WebringEntry.updateOne(
      { _id: alice },
      { $set: { result: "blocked" } },
    );
    await WebringEntry.updateOne(
      { _id: bob },
      { $set: { result: "reachable" } },
    );
    const directory = await roster();
    expect(directory.map((site) => site.status)).toEqual([
      "review",
      "reachable",
      "unchecked",
    ]);
    expect(reachableSites(directory).map((site) => site.handle)).toEqual(["b"]);
    expect((await random(shuffle)).headers.get("Location")).toBe(site("b").url);
    expect(await destination("b")).toBe(site("c").url);
    await WebringEntry.updateOne(
      { _id: alice },
      { $set: { result: "reachable" } },
    );
    expect(reachableSites(await roster()).map((site) => site.handle)).toEqual([
      "a",
      "b",
    ]);
  });

  it("counts confirmed checks once per day and notifies only on crossing the outage threshold", async () => {
    await approve(await submit(alice, "a"));
    checkWebsite.mockResolvedValue("timeout");
    await Promise.all([checkWebring(day(1)), checkWebring(day(1))]);
    await checkWebring(day(1));
    expect((await WebringEntry.findById(alice))?.failures).toBe(1);
    expect((await roster())[0].status).toBe("review");
    checkWebsite
      .mockResolvedValueOnce("blocked")
      .mockResolvedValueOnce("error")
      .mockResolvedValueOnce("http");
    for (const d of [2, 3, 4]) await checkWebring(day(d));
    expect(await destination()).toBe(site("a").url);
    expect(await Notification.countDocuments()).toBe(0);
    await Promise.all([checkWebring(day(5)), checkWebring(day(5))]);
    await checkWebring(day(6));
    expect(
      await Notification.countDocuments({
        userId: alice,
        type: "webring_outage",
      }),
    ).toBe(1);
    expect(addBulk).toHaveBeenCalledTimes(1);
    expect(await destination()).toBe("/webring");
    expect(await destination("a")).toBe("/webring");
    await approve(await submit(bob, "b"));
    for (const forward of [true, false])
      expect(await destination("b", forward)).toBe(site("b").url);
    expect(await destination()).toBe(site("b").url);
    checkWebsite.mockResolvedValue("reachable");
    await checkWebring(day(7));
    expect(await destination("b")).toBe(site("a").url);
    expect(await WebringEntry.findById(alice).lean()).toMatchObject({
      failures: 0,
      result: "reachable",
      checkedUrl: site("a").url,
    });
  });

  it("discards a late failure after a URL change and checks the new URL independently", async () => {
    await approve(await submit(alice, "a"));
    await WebringEntry.updateOne({ _id: alice }, { $set: { failures: 2 } });
    const update = await submit(alice, "a", "https://new.example.org/");
    checkWebsite.mockImplementationOnce(async () => {
      await approve(update);
      return "timeout";
    });
    await checkWebring(day(1));
    expect((await roster())[0]).toMatchObject({
      url: "https://new.example.org/",
      status: "unchecked",
    });
    expect(await Notification.countDocuments()).toBe(0);
    checkWebsite.mockResolvedValue("reachable");
    await checkWebring(day(1));
    expect(checkWebsite).toHaveBeenLastCalledWith("https://new.example.org/");
    expect((await roster())[0].status).toBe("reachable");
  });

  it("retires the last site, cancels updates and discards late checks even after rejoining", async () => {
    await approve(await submit(alice, "a"));
    await WebringEntry.updateOne({ _id: alice }, { $set: { failures: 2 } });
    const update = await submit(alice, "a", "https://new.example.org/");
    const started = Promise.withResolvers<void>();
    const response = Promise.withResolvers<string>();
    checkWebsite.mockImplementation(() => {
      started.resolve();
      return response.promise;
    });
    const checking = checkWebring(day(1));
    await started.promise;
    expect((await leaveWebring()).ok).toBe(true);
    expect(await roster()).toEqual([]);
    expect(await destination()).toBe("/webring");
    for (const forward of [true, false])
      expect(await destination("a", forward)).toBe("/webring?missing=1");
    await checkWebring(day(2));
    expect(checkWebsite).toHaveBeenCalledTimes(1);
    expect(await WebringRequest.countDocuments({ status: "left" })).toBe(1);
    login(head, "Head");
    expect((await reviewWebring({ id: update, decision: "approve" })).ok).toBe(
      false,
    );
    login(bob);
    expect((await submitWebring(site("a"))).ok).toBe(false);
    await approve(await submit(bob, "b"));
    await approve(await submit(alice, "a"));
    response.resolve("http");
    await checking;
    expect(await Notification.countDocuments()).toBe(0);
    expect((await roster()).map((item) => item.handle)).toEqual(["a", "b"]);
    expect((await roster())[0].status).toBe("unchecked");
  });
});
