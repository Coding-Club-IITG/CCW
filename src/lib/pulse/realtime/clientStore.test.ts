import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import {
  canSendPulseCommand,
  createPulseClientStore,
  PULSE_RETRY_MAX_MS,
  PULSE_SYNC_TIMEOUT_MS,
  type PulseTransport,
} from "@/lib/pulse/realtime/clientStore";
import { VALID_PULSE_FIXTURES } from "@/lib/pulse/realtime/fixtures";
import { makePulseRealtimeError } from "@/lib/pulse/realtime/protocol";

class FakeTransport implements PulseTransport {
  listeners = new Map<string, Array<(payload: unknown) => void>>();
  sent: Array<{ event: string; payload: Record<string, unknown> }> = [];
  disconnected = false;
  constructor(readonly auth: Record<string, unknown>) {}

  on(event: string, listener: (payload: unknown) => void) {
    this.listeners.set(event, [...(this.listeners.get(event) ?? []), listener]);
  }
  // Keeps listeners so tests can fire callbacks that were already in flight.
  off = vi.fn();
  emit(event: string, payload: unknown) {
    this.sent.push({ event, payload: payload as Record<string, unknown> });
  }
  connect() {}
  disconnect() {
    this.disconnected = true;
  }

  receive(event: string, payload?: unknown) {
    for (const listener of this.listeners.get(event) ?? []) listener(payload);
  }
  last(event: string) {
    return this.sent.findLast((message) => message.event === event)?.payload;
  }
  count(event: string) {
    return this.sent.filter((message) => message.event === event).length;
  }
}

const snapshot = (
  version: number,
  extra: {
    requestId?: unknown;
    quizId?: string;
    role?: string;
    state?: object;
  } = {},
) => ({
  ...VALID_PULSE_FIXTURES.snapshot,
  quizId: extra.quizId ?? "A",
  version,
  ...(extra.requestId ? { requestId: extra.requestId } : {}),
  state: { viewerRole: extra.role ?? "guest", ...extra.state },
});
const event = (version: number, extra: object = {}) => ({
  ...VALID_PULSE_FIXTURES.quizStateChangedEvent,
  eventId: `e${version}`,
  version,
  ...extra,
});
const required = VALID_PULSE_FIXTURES.snapshotRequired;

function setup(getAuth?: () => Record<string, unknown>) {
  const transports: FakeTransport[] = [];
  const client = createPulseClientStore({
    getAuth,
    createTransport: (auth) => {
      const transport = new FakeTransport(auth);
      transports.push(transport);
      return transport;
    },
  });
  const state = () => client.store.getState();
  const latest = () => transports.at(-1)!;

  /** Finishes the handshake and answers the join. */
  async function join(
    version = 10,
    extra: Parameters<typeof snapshot>[1] = {},
  ) {
    await vi.advanceTimersByTimeAsync(0);
    const transport = latest();
    transport.receive("connect");
    const { requestId } = transport.last("pulse.join")!;
    transport.receive(
      "pulse.snapshot",
      snapshot(version, { requestId, ...extra }),
    );
    return transport;
  }
  async function openAndJoin(...args: Parameters<typeof join>) {
    client.open("A");
    return join(...args);
  }
  return { client, transports, state, latest, join, openAndJoin };
}

beforeEach(() => {
  vi.useFakeTimers();
});
afterEach(() => {
  vi.useRealTimers();
});

describe("snapshot and update ordering", () => {
  it("clears an outdated reveal with a corrected personal score", async () => {
    const { state, openAndJoin } = setup();
    const transport = await openAndJoin(10, {
      role: "participant",
      state: {
        results: { optionCounts: { 0: 4 } },
        self: { displayName: "Player" },
      },
    });
    transport.receive(
      "pulse.event",
      event(11, {
        type: "participant.scored",
        payload: { score: -10, results: null },
      }),
    );
    expect(state().view).toMatchObject({
      results: null,
      self: { score: -10, displayName: "Player" },
    });
  });
  it("applies a revealed chart and clears it when the presenter hides results", async () => {
    const { state, openAndJoin } = setup();
    const transport = await openAndJoin(10, { role: "participant" });
    const results = { optionCounts: { 0: 4, 1: 0 } };
    transport.receive(
      "pulse.event",
      event(11, {
        type: "quiz.results.updated",
        payload: { slideId: "s1", results },
      }),
    );
    expect(state().view.results).toEqual(results);
    transport.receive(
      "pulse.event",
      event(12, {
        type: "quiz.results.updated",
        payload: { slideId: "s1", results: null },
      }),
    );
    expect(state().view.results).toBeNull();
    expect(transport.count("pulse.snapshot.request")).toBe(0);
  });
  it("updates host charts without a snapshot request or duplicate counting", async () => {
    const { state, openAndJoin } = setup();
    const transport = await openAndJoin(10, { role: "host" });
    const payload = {
      slideId: "s1",
      participantCount: 1,
      optionCounts: { "0": 1, "1": 0 },
    };
    const update = event(11, { type: "quiz.aggregates.updated", payload });
    transport.receive("pulse.event", update);
    transport.receive("pulse.event", update);
    expect(state().view.aggregates).toEqual(payload);
    expect(transport.count("pulse.snapshot.request")).toBe(0);
  });
  it("starts from the snapshot and ignores duplicate and stale messages", async () => {
    const { state, openAndJoin } = setup();
    const transport = await openAndJoin();
    expect(state()).toMatchObject({
      status: "synchronized",
      role: "guest",
      lastReceivedVersion: 10,
      quiz: { status: "lobby" },
    });

    transport.receive("pulse.event", event(11));
    transport.receive(
      "pulse.event",
      event(11, { payload: { status: "ended" } }),
    );
    transport.receive(
      "pulse.event",
      event(9, { payload: { status: "ended" } }),
    );
    transport.receive("pulse.snapshot", snapshot(10));
    transport.receive("pulse.snapshot", snapshot(12, { requestId: "late" }));
    expect(state()).toMatchObject({
      lastReceivedVersion: 11,
      quiz: { status: "live" },
    });
    expect(transport.count("pulse.snapshot.request")).toBe(0);
  });

  it("holds events that arrive before the first snapshot and replays them in order", async () => {
    const { client, state, latest } = setup();
    client.open("A");
    await vi.advanceTimersByTimeAsync(0);
    const transport = latest();
    transport.receive("connect");
    transport.receive(
      "pulse.event",
      event(12, { payload: { status: "paused" } }),
    );
    transport.receive("pulse.event", event(11));
    expect(state()).toMatchObject({ status: "connecting", quiz: null });

    const { requestId } = transport.last("pulse.join")!;
    transport.receive("pulse.snapshot", snapshot(10, { requestId }));
    expect(state()).toMatchObject({
      status: "synchronized",
      lastReceivedVersion: 12,
      quiz: { status: "paused" },
    });
  });

  it("requests one snapshot on a gap and reconciles newer buffered events", async () => {
    const { state, openAndJoin } = setup();
    const transport = await openAndJoin(11);
    transport.receive("pulse.event", event(13));
    transport.receive(
      "pulse.event",
      event(14, { payload: { status: "paused" } }),
    );
    expect(state()).toMatchObject({
      status: "reconnecting",
      lastReceivedVersion: 11,
    });
    expect(canSendPulseCommand(state(), "counter.increment")).toBe(false);
    expect(transport.count("pulse.snapshot.request")).toBe(1);

    const { requestId } = transport.last("pulse.snapshot.request")!;
    transport.receive("pulse.snapshot", snapshot(13, { requestId }));
    expect(state()).toMatchObject({
      status: "synchronized",
      lastReceivedVersion: 14,
      quiz: { status: "paused" },
    });
    expect(transport.count("pulse.snapshot.request")).toBe(1);
  });

  it("advances over versions hidden from this role without a snapshot", async () => {
    const { state, openAndJoin } = setup();
    const transport = await openAndJoin(11);
    transport.receive(
      "pulse.event",
      VALID_PULSE_FIXTURES.filteredCatchUpEventV13,
    );
    expect(state()).toMatchObject({
      status: "synchronized",
      lastReceivedVersion: 13,
    });
    expect(transport.count("pulse.snapshot.request")).toBe(0);
  });

  it("resynchronizes on snapshot.required and on updates it cannot apply", async () => {
    const { state, openAndJoin } = setup();
    const transport = await openAndJoin(11);
    transport.receive("snapshot.required", { ...required, quizId: "B" });
    expect(state().status).toBe("synchronized");

    transport.receive("snapshot.required", required);
    let { requestId } = transport.last("pulse.snapshot.request")!;
    transport.receive("pulse.snapshot", snapshot(13, { requestId }));
    expect(state().status).toBe("synchronized");

    transport.receive(
      "pulse.event",
      event(14, { type: "slide.changed", payload: {} }),
    );
    expect(state().status).toBe("reconnecting");
    requestId = transport.last("pulse.snapshot.request")!.requestId;
    transport.receive("pulse.snapshot", snapshot(14, { requestId }));
    expect(state()).toMatchObject({
      status: "synchronized",
      lastReceivedVersion: 14,
    });
  });

  it("asks again when snapshot.required arrives during a request", async () => {
    const { state, openAndJoin } = setup();
    const transport = await openAndJoin(11);
    transport.receive("snapshot.required", required);
    transport.receive("snapshot.required", required);
    transport.receive("snapshot.required", required);
    expect(transport.count("pulse.snapshot.request")).toBe(1);
    for (const expected of ["reconnecting", "synchronized"]) {
      const { requestId } = transport.last("pulse.snapshot.request")!;
      transport.receive("pulse.snapshot", snapshot(13, { requestId }));
      expect(state().status).toBe(expected);
    }
    expect(transport.count("pulse.snapshot.request")).toBe(2);
  });
});

describe("subscription lifecycle", () => {
  it("installs each listener once per connection across repeated mounts", async () => {
    const { client, transports, openAndJoin } = setup();
    await openAndJoin();
    client.close();
    await openAndJoin();
    expect(transports).toHaveLength(2);
    expect(transports[0].off).toHaveBeenCalledOnce();
    expect(transports[0].disconnected).toBe(true);
    for (const transport of transports) {
      for (const listeners of transport.listeners.values()) {
        expect(listeners).toHaveLength(1);
      }
    }
  });

  it("opens nothing when unmounted before credentials are ready", async () => {
    const { client, transports } = setup();
    client.open("A");
    client.close();
    await vi.advanceTimersByTimeAsync(60_000);
    expect(transports).toHaveLength(0);
  });

  it("leaves the old quiz on a switch and ignores its delayed messages", async () => {
    const { client, state, transports, openAndJoin, join } = setup();
    const old = await openAndJoin(10, { state: { secret: "A" } });
    client.open("B");
    expect(old.count("pulse.leave")).toBe(1);
    expect(state()).toMatchObject({ quizId: "B", quiz: null, view: {} });

    const fresh = await join(3, { quizId: "B" });
    old.receive("pulse.event", event(11));
    old.receive("pulse.snapshot", snapshot(50));
    old.receive("disconnect", "transport close");
    old.receive("pulse.access.ended", { quizId: "A" });
    // Even on the new connection, messages for quiz A do not apply.
    fresh.receive("pulse.event", event(4));
    fresh.receive("pulse.snapshot", snapshot(50));
    expect(state()).toMatchObject({
      quizId: "B",
      status: "synchronized",
      lastReceivedVersion: 3,
      quiz: { status: "lobby" },
    });
    expect(transports).toHaveLength(2);
  });
});

describe("reconnecting", () => {
  it("reauthenticates, rejoins and enables controls only after the new snapshot", async () => {
    let session = 0;
    const { state, transports, openAndJoin, latest } = setup(() => ({
      session: ++session,
    }));
    const first = await openAndJoin(20);
    expect(canSendPulseCommand(state(), "counter.increment")).toBe(true);

    first.receive("disconnect", "transport close");
    expect(state()).toMatchObject({ status: "reconnecting", role: "guest" });
    expect(canSendPulseCommand(state(), "counter.increment")).toBe(false);

    await vi.advanceTimersByTimeAsync(500);
    expect(transports).toHaveLength(2);
    expect(latest().auth).toEqual({ session: 2, quizId: "A" });
    latest().receive("connect");
    const { requestId } = latest().last("pulse.join")!;
    latest().receive("pulse.ack", {
      type: "pulse.ack",
      ok: true,
      quizId: "A",
      requestId,
      serverTime: "2026-12-22T10:00:00Z",
    });
    expect(state().status).toBe("reconnecting");

    // A new connection may legitimately start from a lower version.
    latest().receive("pulse.snapshot", snapshot(2, { requestId }));
    expect(state()).toMatchObject({
      status: "synchronized",
      lastReceivedVersion: 2,
    });
  });

  it("backs off between failed attempts and recovers from a silent server", async () => {
    const { client, state, transports, latest } = setup();
    client.open("A");
    await vi.advanceTimersByTimeAsync(0);
    for (let attempt = 0; attempt < 8; attempt++) {
      const before = transports.length;
      latest().receive("connect_error", new Error("xhr poll error"));
      expect(state().status).toBe("reconnecting");
      const start = Date.now();
      await vi.advanceTimersToNextTimerAsync();
      const ceiling = Math.min(PULSE_RETRY_MAX_MS, 500 * 2 ** attempt);
      expect(Date.now() - start).toBeGreaterThanOrEqual(ceiling / 2);
      expect(Date.now() - start).toBeLessThanOrEqual(ceiling);
      expect(transports).toHaveLength(before + 1);
    }
    latest().receive("connect");
    await vi.advanceTimersByTimeAsync(PULSE_SYNC_TIMEOUT_MS);
    expect(state().status).toBe("reconnecting");
    expect(latest().disconnected).toBe(true);
  });

  it("fails commands that lose their connection and keeps the retry key", async () => {
    const { client, openAndJoin, join } = setup();
    const transport = await openAndJoin();
    const pending = client.sendCommand("counter.increment", { delta: 1 }, "k1");
    transport.receive("disconnect", "transport close");
    await expect(pending).resolves.toMatchObject({
      ok: false,
      idempotencyKey: "k1",
      error: { code: "PULSE_REALTIME_UNAVAILABLE", retryable: true },
    });

    await vi.advanceTimersByTimeAsync(500);
    const next = await join();
    const retry = client.sendCommand("counter.increment", { delta: 1 }, "k1");
    const message = next.last("pulse.command")!;
    expect(message.idempotencyKey).toBe("k1");
    next.receive("pulse.ack", {
      ...VALID_PULSE_FIXTURES.ackSuccess,
      requestId: message.requestId,
    });
    await expect(retry).resolves.toMatchObject({ ok: true });
  });
});

describe("access changes", () => {
  const hostState = { participants: [{ email: "p1@iitg.ac.in" }] };

  it("clears private data and stops when access ends", async () => {
    const { state, transports, openAndJoin } = setup();
    const transport = await openAndJoin(10, { role: "host", state: hostState });
    transport.receive("pulse.access.ended", {
      type: "pulse.access.ended",
      quizId: "A",
    });
    transport.receive("disconnect", "io server disconnect");
    await vi.advanceTimersByTimeAsync(120_000);
    expect(state()).toMatchObject({
      status: "access_denied",
      role: null,
      quiz: null,
      view: {},
      lastReceivedVersion: null,
    });
    expect(transports).toHaveLength(1);
  });

  it.each(["handshake", "join"])(
    "stops when a user blocked while offline is refused at the %s",
    async (stage) => {
      const { client, state, transports, openAndJoin, latest, join } = setup();
      const first = await openAndJoin(10, { state: { self: { score: 5 } } });
      first.receive("disconnect", "transport close");
      await vi.advanceTimersByTimeAsync(500);
      const error = makePulseRealtimeError("PULSE_NOT_AUTHORIZED", "Refused.");
      if (stage === "handshake") {
        latest().receive(
          "connect_error",
          Object.assign(new Error("Refused."), { data: error }),
        );
      } else {
        latest().receive("connect");
        latest().receive("pulse.ack", {
          ...VALID_PULSE_FIXTURES.ackFailure,
          requestId: latest().last("pulse.join")!.requestId,
          error,
        });
      }
      expect(state()).toMatchObject({
        status: "access_denied",
        view: {},
        error: { message: "Refused." },
      });
      await vi.advanceTimersByTimeAsync(120_000);
      expect(transports).toHaveLength(2);

      client.retry();
      await join();
      expect(state().status).toBe("synchronized");
    },
  );

  it("accepts a new role at the same version and drops host data", async () => {
    const { state, openAndJoin } = setup();
    const transport = await openAndJoin(10, { role: "host", state: hostState });
    expect(canSendPulseCommand(state(), "quiz.pause")).toBe(true);
    transport.receive("pulse.snapshot", snapshot(10, { role: "participant" }));
    expect(state()).toMatchObject({
      status: "reconnecting",
      role: "participant",
      view: { viewerRole: "participant" },
    });
    expect(state().view).not.toHaveProperty("participants");

    // It joins once more so the server records the participant identity.
    expect(transport.count("pulse.join")).toBe(2);
    const { requestId } = transport.last("pulse.join")!;
    transport.receive(
      "pulse.snapshot",
      snapshot(10, { requestId, role: "participant" }),
    );
    expect(state()).toMatchObject({
      status: "synchronized",
      role: "participant",
    });
    expect(transport.count("pulse.join")).toBe(2);
    expect(canSendPulseCommand(state(), "quiz.pause")).toBe(false);
  });

  it("drops host data at once when a demotion snapshot is older, then refreshes", async () => {
    const { state, openAndJoin } = setup();
    const transport = await openAndJoin(10, { role: "host", state: hostState });
    transport.receive("pulse.event", event(11));
    transport.receive("pulse.snapshot", snapshot(10, { role: "participant" }));
    expect(state()).toMatchObject({
      status: "reconnecting",
      role: "participant",
    });
    expect(state().view).not.toHaveProperty("participants");
    const { requestId } = transport.last("pulse.join")!;
    transport.receive(
      "pulse.snapshot",
      snapshot(11, { requestId, role: "participant" }),
    );
    expect(state()).toMatchObject({
      status: "synchronized",
      lastReceivedVersion: 11,
    });
  });

  it("accepts a presenter change at the same version without joining again", async () => {
    const { state, openAndJoin } = setup();
    const transport = await openAndJoin(10, { role: "host" });
    expect(canSendPulseCommand(state(), "presenter.navigate")).toBe(false);
    transport.receive("pulse.snapshot", snapshot(10, { role: "presenter" }));
    expect(state()).toMatchObject({
      status: "synchronized",
      role: "presenter",
    });
    expect(canSendPulseCommand(state(), "presenter.navigate")).toBe(true);
    expect(transport.count("pulse.join")).toBe(1);
  });

  it("applies a demotion that happened while disconnected", async () => {
    const { state, openAndJoin, join } = setup();
    const first = await openAndJoin(10, { role: "host", state: hostState });
    first.receive("disconnect", "transport close");
    await vi.advanceTimersByTimeAsync(500);
    await join(10, { role: "participant" });
    expect(state()).toMatchObject({
      status: "synchronized",
      role: "participant",
    });
    expect(state().view).not.toHaveProperty("participants");
  });
});
