import { z } from "zod";

import {
  createPulseCommandHandler,
  type PulseAuthDecision,
} from "@/lib/pulse/realtime/commandHandler";
import type {
  PulseIdempotencyStore,
  PulseStoredOutcome,
} from "@/lib/pulse/realtime/idempotencyStore";
import type {
  PulseCounterIncrementedEvent,
  PulseVerifiedActor,
} from "@/lib/pulse/realtime/protocol";

export const TEST_COUNTER_COMMAND = "counter.increment";

/** Test-only counter payload schema. Never used for real quiz gameplay or scoring. */
export const testCounterIncrementPayloadSchema = z.strictObject({
  delta: z.number().int().min(1).max(1_000_000),
});
export type TestCounterIncrementPayload = z.infer<
  typeof testCounterIncrementPayloadSchema
>;

export type TestCounterState = {
  value: number;
  version: number;
};

/**
 * Isolated test-only counter service with a commit ledger so dropped-ack,
 * crash-after-commit, and Phase 4.3 reconciliation flows can be exercised
 * without implementing quiz actions.
 */
export function createTestCounterService(options: {
  store: PulseIdempotencyStore;
  authorize: (context: {
    quizId: string;
    command: string;
    actor: PulseVerifiedActor;
  }) => Promise<PulseAuthDecision>;
  broadcast?: (event: PulseCounterIncrementedEvent) => Promise<void> | void;
  initialVersion?: number;
  keyPrefix?: string;
  retentionSeconds?: number;
  pendingLeaseMs?: number;
  waitTimeoutMs?: number;
  pollIntervalMs?: number;
  now?: () => number;
  /** Optional test hook run right after committing a mutation (e.g. to simulate crash/timeout). */
  afterCommit?: (context: {
    quizId: string;
    idempotencyKey: string;
    outcome: PulseStoredOutcome;
    event: PulseCounterIncrementedEvent;
  }) => Promise<void> | void;
}) {
  const states = new Map<string, TestCounterState>();
  const committed = new Map<
    string,
    { outcome: PulseStoredOutcome; event: PulseCounterIncrementedEvent }
  >();
  let mutationCount = 0;

  const ledgerKey = (
    quizId: string,
    actor: Pick<PulseVerifiedActor, "kind" | "id">,
    idempotencyKey: string,
  ) => `${quizId}:${actor.kind}:${actor.id}:${idempotencyKey}`;

  const getState = (quizId: string): TestCounterState =>
    states.get(quizId) ?? {
      value: 0,
      version: options.initialVersion ?? 0,
    };

  const now = options.now ?? (() => Date.now());

  const handleCommand = createPulseCommandHandler<
    TestCounterIncrementPayload,
    PulseCounterIncrementedEvent
  >({
    command: TEST_COUNTER_COMMAND,
    payloadSchema: testCounterIncrementPayloadSchema,
    store: options.store,
    authorize: options.authorize,
    broadcast: options.broadcast,
    keyPrefix: options.keyPrefix,
    retentionSeconds: options.retentionSeconds,
    pendingLeaseMs: options.pendingLeaseMs,
    waitTimeoutMs: options.waitTimeoutMs,
    pollIntervalMs: options.pollIntervalMs,
    now,
    async execute({ quizId, actor, idempotencyKey, payload }) {
      const current = getState(quizId);
      const next: TestCounterState = {
        value: current.value + payload.delta,
        version: current.version + 1,
      };
      states.set(quizId, next);
      mutationCount += 1;

      const serverTime = new Date(now()).toISOString();
      const outcome: PulseStoredOutcome = {
        version: next.version,
        serverTime,
        result: { value: next.value, delta: payload.delta },
      };
      const event: PulseCounterIncrementedEvent = {
        eventId: `e${next.version}-${quizId}`,
        quizId,
        version: next.version,
        type: "counter.incremented",
        serverTime,
        payload: { delta: payload.delta, value: next.value },
      };
      committed.set(ledgerKey(quizId, actor, idempotencyKey), {
        outcome,
        event,
      });

      if (options.afterCommit) {
        await options.afterCommit({ quizId, idempotencyKey, outcome, event });
      }

      return {
        ok: true,
        version: next.version,
        result: outcome.result,
        event,
      };
    },
    async reconcile({ quizId, actor, idempotencyKey }) {
      const found = committed.get(ledgerKey(quizId, actor, idempotencyKey));
      if (!found) return { found: false };
      return { found: true, outcome: found.outcome };
    },
  });

  return {
    handleCommand,
    getState,
    getMutationCount: () => mutationCount,
  };
}
