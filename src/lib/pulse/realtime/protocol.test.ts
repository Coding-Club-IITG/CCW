import { describe, expect, it } from "vitest";

import {
  INVALID_PULSE_CLIENT_FIXTURES,
  INVALID_PULSE_SERVER_FIXTURES,
  PULSE_TEST_QUIZ_A,
  VALID_PULSE_FIXTURES,
} from "@/lib/pulse/realtime/fixtures";
import {
  PULSE_MESSAGE_DIRECTIONS,
  PULSE_REALTIME_ERROR_CODES,
  PULSE_REALTIME_ERROR_SPECS,
  canonicalJson,
  createCommandMessage,
  evaluateVersionContinuity,
  hashCommandPayload,
  parsePulseMessage,
  pulseAckSchema,
  pulseClientMessageSchema,
  pulseCommandEnvelopeSchema,
  pulseEventEnvelopeSchema,
  pulseIncrementalEventSchema,
  pulseServerMessageSchema,
  pulseSnapshotRequiredSchema,
  pulseSnapshotSchema,
} from "@/lib/pulse/realtime/protocol";

describe("Pulse realtime wire format", () => {
  it("accepts all shared valid client and server fixtures", () => {
    expect(
      parsePulseMessage(pulseClientMessageSchema, VALID_PULSE_FIXTURES.join).ok,
    ).toBe(true);
    expect(
      parsePulseMessage(
        pulseClientMessageSchema,
        VALID_PULSE_FIXTURES.snapshotRequest,
      ).ok,
    ).toBe(true);
    expect(
      parsePulseMessage(
        pulseCommandEnvelopeSchema,
        VALID_PULSE_FIXTURES.commandEnvelope,
      ).ok,
    ).toBe(true);
    expect(
      parsePulseMessage(
        pulseClientMessageSchema,
        VALID_PULSE_FIXTURES.commandR1K1,
      ).ok,
    ).toBe(true);
    expect(
      parsePulseMessage(
        pulseClientMessageSchema,
        VALID_PULSE_FIXTURES.commandRetryR2K1,
      ).ok,
    ).toBe(true);
    expect(
      parsePulseMessage(pulseSnapshotSchema, VALID_PULSE_FIXTURES.snapshot).ok,
    ).toBe(true);
    expect(
      parsePulseMessage(
        pulseIncrementalEventSchema,
        VALID_PULSE_FIXTURES.quizStateChangedEvent,
      ).ok,
    ).toBe(true);
    expect(
      parsePulseMessage(
        pulseEventEnvelopeSchema,
        VALID_PULSE_FIXTURES.filteredCatchUpEventV13,
      ).ok,
    ).toBe(true);
    expect(
      parsePulseMessage(
        pulseSnapshotRequiredSchema,
        VALID_PULSE_FIXTURES.snapshotRequired,
      ).ok,
    ).toBe(true);
    expect(
      parsePulseMessage(pulseAckSchema, VALID_PULSE_FIXTURES.ackSuccess).ok,
    ).toBe(true);
    expect(
      parsePulseMessage(pulseAckSchema, VALID_PULSE_FIXTURES.ackFailure).ok,
    ).toBe(true);
    expect(
      parsePulseMessage(
        pulseServerMessageSchema,
        VALID_PULSE_FIXTURES.quizStateChangedEvent,
      ).ok,
    ).toBe(true);
  });

  it.each(INVALID_PULSE_CLIENT_FIXTURES)(
    "rejects invalid client packet: $name",
    ({ value }) => {
      const parsed = parsePulseMessage(pulseClientMessageSchema, value);
      expect(parsed.ok).toBe(false);
      if (!parsed.ok) {
        expect(parsed.error.code).toBe("PULSE_INVALID_MESSAGE");
        expect(parsed.error.retryable).toBe(false);
      }
    },
  );

  it.each(INVALID_PULSE_SERVER_FIXTURES)(
    "rejects invalid server packet: $name",
    ({ value }) => {
      const parsed = parsePulseMessage(pulseServerMessageSchema, value);
      expect(parsed.ok).toBe(false);
      if (!parsed.ok) {
        expect(parsed.error.code).toBe("PULSE_INVALID_MESSAGE");
      }
    },
  );

  it("defines directions for every protocol message and specs for every error code", () => {
    expect(PULSE_MESSAGE_DIRECTIONS["pulse.join"]).toBe("client->server");
    expect(PULSE_MESSAGE_DIRECTIONS["pulse.snapshot.request"]).toBe(
      "client->server",
    );
    expect(PULSE_MESSAGE_DIRECTIONS["pulse.command"]).toBe("client->server");
    expect(PULSE_MESSAGE_DIRECTIONS["pulse.ack"]).toBe("server->client");
    expect(PULSE_MESSAGE_DIRECTIONS["pulse.snapshot"]).toBe("server->client");
    expect(PULSE_MESSAGE_DIRECTIONS["snapshot.required"]).toBe(
      "server->client",
    );

    for (const code of PULSE_REALTIME_ERROR_CODES) {
      expect(PULSE_REALTIME_ERROR_SPECS[code]).toMatchObject({
        code,
        status: expect.any(Number),
        retryable: expect.any(Boolean),
        recovery: expect.any(String),
      });
    }
  });

  it("separates requestId from idempotencyKey for retries vs deliberate new actions", () => {
    const first = createCommandMessage({
      quizId: PULSE_TEST_QUIZ_A,
      command: "counter.increment",
      payload: { delta: 1 },
    });
    const retry = createCommandMessage({
      quizId: PULSE_TEST_QUIZ_A,
      command: "counter.increment",
      payload: { delta: 1 },
      idempotencyKey: first.idempotencyKey,
    });
    const deliberateNew = createCommandMessage({
      quizId: PULSE_TEST_QUIZ_A,
      command: "counter.increment",
      payload: { delta: 1 },
    });

    expect(retry.idempotencyKey).toBe(first.idempotencyKey);
    expect(retry.requestId).not.toBe(first.requestId);
    expect(deliberateNew.idempotencyKey).not.toBe(first.idempotencyKey);
    expect(deliberateNew.requestId).not.toBe(first.requestId);
  });

  it("hashes payloads canonically regardless of object key order", () => {
    expect(canonicalJson({ b: 2, a: { d: 4, c: 3 } })).toBe(
      canonicalJson({ a: { c: 3, d: 4 }, b: 2 }),
    );
    expect(hashCommandPayload("counter.increment", { a: 1, b: 2 })).toBe(
      hashCommandPayload("counter.increment", { b: 2, a: 1 }),
    );
    expect(hashCommandPayload("counter.increment", { delta: 1 })).not.toBe(
      hashCommandPayload("counter.increment", { delta: 2 }),
    );
  });
});

describe("version continuity & filtered/private event gap detection", () => {
  it("applies contiguous versions and ignores duplicate or stale versions", () => {
    expect(
      evaluateVersionContinuity({ lastVersion: 10, incomingVersion: 11 }),
    ).toEqual({
      action: "apply",
      nextVersion: 11,
      privateGapSkipped: false,
    });
    expect(
      evaluateVersionContinuity({ lastVersion: 11, incomingVersion: 11 }),
    ).toEqual({ action: "ignore", reason: "duplicate_or_stale" });
    expect(
      evaluateVersionContinuity({ lastVersion: 11, incomingVersion: 9 }),
    ).toEqual({ action: "ignore", reason: "duplicate_or_stale" });
  });

  it("requests a snapshot when version 13 arrives after 11 with uncertain continuity", () => {
    expect(
      evaluateVersionContinuity({
        lastVersion: 11,
        incomingVersion: VALID_PULSE_FIXTURES.gapEventV13AfterV11.version,
      }),
    ).toEqual({
      action: "snapshot_required",
      reason: "gap_detected",
      lastVersion: 11,
      incomingVersion: 13,
    });
  });

  it("lets a participant catch up past a private host-only version without restricted data", () => {
    const event = VALID_PULSE_FIXTURES.filteredCatchUpEventV13;
    expect(
      evaluateVersionContinuity({
        lastVersion: 11,
        incomingVersion: event.version,
        prevVisibleVersion: event.prevVisibleVersion,
      }),
    ).toEqual({
      action: "apply",
      nextVersion: 13,
      privateGapSkipped: true,
    });
    expect(JSON.stringify(event)).not.toContain("host");
    expect(JSON.stringify(event)).not.toContain("e12");

    // If a participant actually missed a public event (still at v10), snapshot is still required.
    expect(
      evaluateVersionContinuity({
        lastVersion: 10,
        incomingVersion: event.version,
        prevVisibleVersion: event.prevVisibleVersion,
      }),
    ).toEqual({
      action: "snapshot_required",
      reason: "gap_detected",
      lastVersion: 10,
      incomingVersion: 13,
    });
  });
});
