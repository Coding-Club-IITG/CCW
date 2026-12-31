import { randomBytes } from "node:crypto";
import type { z } from "zod";

import {
  PULSE_IDEMPOTENCY_DEFAULTS,
  buildIdempotencyKey,
  createRedisIdempotencyStore,
  type PulseIdempotencyRecord,
  type PulseIdempotencyStore,
  type PulseStoredOutcome,
} from "@/lib/pulse/realtime/idempotencyStore";
import {
  hashCommandPayload,
  makePulseRealtimeError,
  parsePulseMessage,
  pulseCommandMessageSchema,
  pulseRequestIdSchema,
  type PulseAck,
  type PulseAckFailure,
  type PulseAckSuccess,
  type PulseCommandMessage,
  type PulseIncrementalEvent,
  type PulseRealtimeError,
  type PulseVerifiedActor,
} from "@/lib/pulse/realtime/protocol";
import { logger } from "@/lib/utils";

export type PulseAuthDecision =
  | { ok: true }
  | { ok: false; error: PulseRealtimeError };

export type PulseCommandExecutionContext<TPayload> = {
  quizId: string;
  actor: PulseVerifiedActor;
  requestId: string;
  idempotencyKey: string;
  command: string;
  payload: TPayload;
  expectedVersion?: number;
};

export type PulseCommandExecutionResult<TEvent = PulseIncrementalEvent> =
  | {
      ok: true;
      version?: number;
      result?: Record<string, unknown>;
      event?: TEvent;
    }
  | {
      ok: false;
      /** Must be true ONLY if the mutation is guaranteed NOT to have committed. */
      committed: false;
      error: PulseRealtimeError;
    };

export type PulseReconcileResult<TEvent = PulseIncrementalEvent> =
  | {
      found: true;
      outcome: PulseStoredOutcome;
      /** Provide only if the caller knows the event has NOT been broadcast yet. */
      event?: TEvent;
    }
  | { found: false };

export type PulseCommandHandlerOptions<
  TPayload extends Record<string, unknown>,
  TEvent = PulseIncrementalEvent,
> = {
  command: string;
  payloadSchema: z.ZodType<TPayload>;
  /** Phase 4.2 permission check. Runs on EVERY attempt, including replays. */
  authorize: (context: {
    quizId: string;
    command: string;
    actor: PulseVerifiedActor;
  }) => Promise<PulseAuthDecision>;
  /** Runs the mutation exactly once per scoped idempotency key. */
  execute: (
    context: PulseCommandExecutionContext<TPayload>,
  ) => Promise<PulseCommandExecutionResult<TEvent>>;
  /**
   * Optional Phase 4.3 hook to inspect whether a mutation with this scope and
   * idempotencyKey already committed when an earlier attempt timed out or failed.
   */
  reconcile?: (context: {
    quizId: string;
    actor: PulseVerifiedActor;
    command: string;
    idempotencyKey: string;
    payloadHash: string;
  }) => Promise<PulseReconcileResult<TEvent>>;
  /** Emits an incremental update event. Called at most once for a winning execution. */
  broadcast?: (event: TEvent) => Promise<void> | void;
  /** Defaults to the atomic Redis Lua script store. */
  store?: PulseIdempotencyStore;
  keyPrefix?: string;
  retentionSeconds?: number;
  pendingLeaseMs?: number;
  waitTimeoutMs?: number;
  pollIntervalMs?: number;
  now?: () => number;
  sleep?: (ms: number) => Promise<void>;
};

const defaultSleep = (ms: number) =>
  new Promise<void>((resolve) => setTimeout(resolve, ms));

function extractSafeRequestId(raw: unknown): string {
  if (raw && typeof raw === "object" && "requestId" in raw) {
    const parsed = pulseRequestIdSchema.safeParse(
      (raw as Record<string, unknown>).requestId,
    );
    if (parsed.success) return parsed.data;
  }
  return "unknown";
}

function isoTime(ms: number): string {
  return new Date(ms).toISOString();
}

function successAck(input: {
  quizId: string;
  requestId: string;
  idempotencyKey: string;
  command: string;
  outcome: PulseStoredOutcome;
  replayed: boolean;
}): PulseAckSuccess {
  return {
    type: "pulse.ack",
    ok: true,
    quizId: input.quizId,
    requestId: input.requestId,
    idempotencyKey: input.idempotencyKey,
    command: input.command,
    ...(input.outcome.version !== undefined
      ? { version: input.outcome.version }
      : {}),
    serverTime: input.outcome.serverTime,
    replayed: input.replayed,
    ...(input.outcome.result !== undefined
      ? { result: input.outcome.result }
      : {}),
  };
}

function failureAck(input: {
  quizId?: string;
  requestId: string;
  idempotencyKey?: string;
  command?: string;
  serverTime: string;
  replayed?: boolean;
  error: PulseRealtimeError;
}): PulseAckFailure {
  return {
    type: "pulse.ack",
    ok: false,
    ...(input.quizId !== undefined ? { quizId: input.quizId } : {}),
    requestId: input.requestId,
    ...(input.idempotencyKey !== undefined
      ? { idempotencyKey: input.idempotencyKey }
      : {}),
    ...(input.command !== undefined ? { command: input.command } : {}),
    serverTime: input.serverTime,
    replayed: input.replayed ?? false,
    error: input.error,
  };
}

/**
 * Reusable typed command handler enforcing:
 * 1. Strict wire & payload validation (rejects unknown / server-only / spoofed fields).
 * 2. Fresh Phase 4.2 authorization on every call (including replays).
 * 3. Scoped atomic Redis idempotency reservation (quiz + actor + command + key).
 * 4. Payload hash verification (conflicts on key reuse with different data).
 * 5. Concurrent duplicate waiting/pending handling.
 * 6. Safe Phase 4.3 reconciliation for uncertain writes (never blindly reapplies).
 * 7. Single broadcast per committed mutation (never re-broadcasts on replay).
 */
export function createPulseCommandHandler<
  TPayload extends Record<string, unknown>,
  TEvent = PulseIncrementalEvent,
>(options: PulseCommandHandlerOptions<TPayload, TEvent>) {
  const store = options.store ?? createRedisIdempotencyStore();
  const keyPrefix = options.keyPrefix ?? PULSE_IDEMPOTENCY_DEFAULTS.keyPrefix;
  const retentionSeconds =
    options.retentionSeconds ?? PULSE_IDEMPOTENCY_DEFAULTS.retentionSeconds;
  const pendingLeaseMs =
    options.pendingLeaseMs ?? PULSE_IDEMPOTENCY_DEFAULTS.pendingLeaseMs;
  const waitTimeoutMs =
    options.waitTimeoutMs ?? PULSE_IDEMPOTENCY_DEFAULTS.waitTimeoutMs;
  const pollIntervalMs =
    options.pollIntervalMs ?? PULSE_IDEMPOTENCY_DEFAULTS.pollIntervalMs;
  const now = options.now ?? (() => Date.now());
  const sleep = options.sleep ?? defaultSleep;

  async function emitBroadcastOnce(event: TEvent | undefined) {
    if (!event || !options.broadcast) return;
    try {
      await options.broadcast(event);
    } catch (error) {
      // Mutation is already committed and persisted; log rather than failing/retrying mutation.
      logger.warn("Pulse command broadcast failed after commit", {
        operation: "pulse_command_broadcast",
        command: options.command,
        errorName: error instanceof Error ? error.name : "UnknownError",
      });
    }
  }

  async function tryReconcile(input: {
    key: string;
    ownerToken: string;
    payloadHash: string;
    message: PulseCommandMessage;
    actor: PulseVerifiedActor;
  }): Promise<PulseAck | null> {
    if (!options.reconcile) return null;
    try {
      const reconciled = await options.reconcile({
        quizId: input.message.quizId,
        actor: input.actor,
        command: input.message.command,
        idempotencyKey: input.message.idempotencyKey,
        payloadHash: input.payloadHash,
      });
      if (!reconciled.found) return null;
      const promoted = await store
        .complete({
          key: input.key,
          ownerToken: input.ownerToken,
          payloadHash: input.payloadHash,
          outcome: reconciled.outcome,
          completedAt: now(),
          retentionSeconds,
          allowReconcile: true,
        })
        .catch(() => false);
      if (promoted) await emitBroadcastOnce(reconciled.event);
      return successAck({
        quizId: input.message.quizId,
        requestId: input.message.requestId,
        idempotencyKey: input.message.idempotencyKey,
        command: input.message.command,
        outcome: reconciled.outcome,
        replayed: true,
      });
    } catch {
      return null;
    }
  }

  function ackFromRecord(
    record: PulseIdempotencyRecord,
    message: PulseCommandMessage,
    payloadHash: string,
  ): PulseAck | null {
    if (record.payloadHash !== payloadHash) {
      return failureAck({
        quizId: message.quizId,
        requestId: message.requestId,
        idempotencyKey: message.idempotencyKey,
        command: message.command,
        serverTime: isoTime(now()),
        error: makePulseRealtimeError(
          "PULSE_IDEMPOTENCY_CONFLICT",
          "This idempotencyKey was already used with a different payload.",
        ),
      });
    }
    if (record.status === "completed") {
      return successAck({
        quizId: message.quizId,
        requestId: message.requestId,
        idempotencyKey: message.idempotencyKey,
        command: message.command,
        outcome: record.outcome,
        replayed: true,
      });
    }
    if (record.status === "failed") {
      return failureAck({
        quizId: message.quizId,
        requestId: message.requestId,
        idempotencyKey: message.idempotencyKey,
        command: message.command,
        serverTime: isoTime(now()),
        replayed: true,
        error: record.error,
      });
    }
    return null;
  }

  async function waitForInFlight(input: {
    key: string;
    ownerToken: string;
    payloadHash: string;
    message: PulseCommandMessage;
    actor: PulseVerifiedActor;
  }): Promise<PulseAck> {
    const deadline = now() + waitTimeoutMs;
    while (now() < deadline) {
      await sleep(Math.min(pollIntervalMs, Math.max(deadline - now(), 0)));
      let current: PulseIdempotencyRecord | null;
      try {
        current = await store.get(input.key);
      } catch {
        return failureAck({
          quizId: input.message.quizId,
          requestId: input.message.requestId,
          idempotencyKey: input.message.idempotencyKey,
          command: input.message.command,
          serverTime: isoTime(now()),
          error: makePulseRealtimeError(
            "PULSE_REALTIME_UNAVAILABLE",
            "Realtime coordination is temporarily unavailable.",
          ),
        });
      }
      if (!current) {
        // Earlier attempt released its reservation after a safe retryable failure.
        return failureAck({
          quizId: input.message.quizId,
          requestId: input.message.requestId,
          idempotencyKey: input.message.idempotencyKey,
          command: input.message.command,
          serverTime: isoTime(now()),
          error: makePulseRealtimeError(
            "PULSE_COMMAND_IN_PROGRESS",
            "Previous attempt did not complete. Retry with the same idempotencyKey.",
          ),
        });
      }
      const settled = ackFromRecord(current, input.message, input.payloadHash);
      if (settled) return settled;
      if (
        current.status === "uncertain" ||
        (current.status === "pending" && now() >= current.leaseExpiresAt)
      ) {
        const reconciled = await tryReconcile(input);
        if (reconciled) return reconciled;
        return failureAck({
          quizId: input.message.quizId,
          requestId: input.message.requestId,
          idempotencyKey: input.message.idempotencyKey,
          command: input.message.command,
          serverTime: isoTime(now()),
          error: makePulseRealtimeError(
            "PULSE_COMMAND_UNCERTAIN",
            "Could not confirm whether this command completed. Refresh snapshot before retrying.",
          ),
        });
      }
    }

    return failureAck({
      quizId: input.message.quizId,
      requestId: input.message.requestId,
      idempotencyKey: input.message.idempotencyKey,
      command: input.message.command,
      serverTime: isoTime(now()),
      error: makePulseRealtimeError(
        "PULSE_COMMAND_IN_PROGRESS",
        "An earlier attempt with the same idempotencyKey is still running.",
      ),
    });
  }

  return async function handleCommand(
    rawMessage: unknown,
    /** Authenticated actor supplied ONLY by Phase 4.2 server auth, never by client input. */
    actor: PulseVerifiedActor,
  ): Promise<PulseAck> {
    // 1. Strict envelope validation (rejects malformed, incomplete, unknown, or spoofed userId fields).
    const parsedMessage = parsePulseMessage(
      pulseCommandMessageSchema,
      rawMessage,
    );
    if (!parsedMessage.ok) {
      return failureAck({
        requestId: extractSafeRequestId(rawMessage),
        serverTime: isoTime(now()),
        error: parsedMessage.error,
      });
    }
    const message = parsedMessage.data;

    if (message.command !== options.command) {
      return failureAck({
        quizId: message.quizId,
        requestId: message.requestId,
        idempotencyKey: message.idempotencyKey,
        command: message.command,
        serverTime: isoTime(now()),
        error: makePulseRealtimeError(
          "PULSE_INVALID_MESSAGE",
          `Unsupported command "${message.command}".`,
        ),
      });
    }

    // 2. Always check current permissions BEFORE touching Redis cache or running execute.
    let authDecision: PulseAuthDecision;
    try {
      authDecision = await options.authorize({
        quizId: message.quizId,
        command: message.command,
        actor,
      });
    } catch {
      return failureAck({
        quizId: message.quizId,
        requestId: message.requestId,
        idempotencyKey: message.idempotencyKey,
        command: message.command,
        serverTime: isoTime(now()),
        error: makePulseRealtimeError(
          "PULSE_REALTIME_UNAVAILABLE",
          "Could not verify permissions right now. Please try again.",
        ),
      });
    }
    if (!authDecision.ok) {
      return failureAck({
        quizId: message.quizId,
        requestId: message.requestId,
        idempotencyKey: message.idempotencyKey,
        command: message.command,
        serverTime: isoTime(now()),
        error: authDecision.error,
      });
    }

    // 3. Validate command-specific payload before reserving an idempotency key.
    const parsedPayload = parsePulseMessage(
      options.payloadSchema,
      message.payload,
    );
    if (!parsedPayload.ok) {
      return failureAck({
        quizId: message.quizId,
        requestId: message.requestId,
        idempotencyKey: message.idempotencyKey,
        command: message.command,
        serverTime: isoTime(now()),
        error: parsedPayload.error,
      });
    }

    // 4. Scoped key + canonical payload hash.
    const key = buildIdempotencyKey(
      {
        quizId: message.quizId,
        actor,
        command: message.command,
        idempotencyKey: message.idempotencyKey,
      },
      keyPrefix,
    );
    const payloadHash = hashCommandPayload(
      message.command,
      parsedPayload.data,
      message.expectedVersion,
    );
    const ownerToken = randomBytes(16).toString("hex");
    const startedAt = now();

    // 5. Atomically reserve or inspect existing record in Redis.
    let reservation: Awaited<ReturnType<PulseIdempotencyStore["reserveOrGet"]>>;
    try {
      reservation = await store.reserveOrGet({
        key,
        payloadHash,
        ownerToken,
        nowMs: startedAt,
        leaseExpiresAt: startedAt + pendingLeaseMs,
        retentionSeconds,
      });
    } catch (error) {
      logger.warn("Pulse command idempotency store unavailable", {
        operation: "pulse_command_reserve",
        command: message.command,
        errorName: error instanceof Error ? error.name : "UnknownError",
      });
      return failureAck({
        quizId: message.quizId,
        requestId: message.requestId,
        idempotencyKey: message.idempotencyKey,
        command: message.command,
        serverTime: isoTime(now()),
        error: makePulseRealtimeError(
          "PULSE_REALTIME_UNAVAILABLE",
          "Realtime coordination is temporarily unavailable.",
        ),
      });
    }

    if (reservation.state === "conflict") {
      return failureAck({
        quizId: message.quizId,
        requestId: message.requestId,
        idempotencyKey: message.idempotencyKey,
        command: message.command,
        serverTime: isoTime(now()),
        error: makePulseRealtimeError(
          "PULSE_IDEMPOTENCY_CONFLICT",
          "This idempotencyKey was already used with a different payload.",
        ),
      });
    }

    if (reservation.state === "completed") {
      return successAck({
        quizId: message.quizId,
        requestId: message.requestId,
        idempotencyKey: message.idempotencyKey,
        command: message.command,
        outcome: reservation.record.outcome,
        replayed: true,
      });
    }

    if (reservation.state === "failed") {
      return failureAck({
        quizId: message.quizId,
        requestId: message.requestId,
        idempotencyKey: message.idempotencyKey,
        command: message.command,
        serverTime: isoTime(now()),
        replayed: true,
        error: reservation.record.error,
      });
    }

    if (reservation.state === "pending") {
      return waitForInFlight({ key, ownerToken, payloadHash, message, actor });
    }

    if (
      reservation.state === "pending_expired" ||
      reservation.state === "uncertain"
    ) {
      // Never blindly reapply an uncertain write: ask 4.3 reconcile first.
      const reconciled = await tryReconcile({
        key,
        ownerToken,
        payloadHash,
        message,
        actor,
      });
      if (reconciled) return reconciled;
      return failureAck({
        quizId: message.quizId,
        requestId: message.requestId,
        idempotencyKey: message.idempotencyKey,
        command: message.command,
        serverTime: isoTime(now()),
        error: makePulseRealtimeError(
          "PULSE_COMMAND_UNCERTAIN",
          "Could not confirm whether this command completed. Refresh snapshot before retrying.",
        ),
      });
    }

    // 6. We won the atomic reservation: execute the mutation exactly once.
    try {
      const execution = await options.execute({
        quizId: message.quizId,
        actor,
        requestId: message.requestId,
        idempotencyKey: message.idempotencyKey,
        command: message.command,
        payload: parsedPayload.data,
        expectedVersion: message.expectedVersion,
      });

      const finishedAt = now();
      if (execution.ok) {
        const outcome: PulseStoredOutcome = {
          ...(execution.version !== undefined
            ? { version: execution.version }
            : {}),
          serverTime: isoTime(finishedAt),
          ...(execution.result !== undefined
            ? { result: execution.result }
            : {}),
        };
        const stored = await store
          .complete({
            key,
            ownerToken,
            payloadHash,
            outcome,
            completedAt: finishedAt,
            retentionSeconds,
          })
          .catch(() => false);
        if (!stored) {
          logger.warn("Pulse command committed but outcome storage failed", {
            operation: "pulse_command_complete",
            command: message.command,
          });
        }
        await emitBroadcastOnce(execution.event);
        return successAck({
          quizId: message.quizId,
          requestId: message.requestId,
          idempotencyKey: message.idempotencyKey,
          command: message.command,
          outcome,
          replayed: false,
        });
      }

      if (execution.error.retryable) {
        await store.release({ key, ownerToken }).catch(() => false);
      } else {
        await store
          .fail({
            key,
            ownerToken,
            payloadHash,
            error: execution.error,
            completedAt: finishedAt,
            retentionSeconds,
          })
          .catch(() => false);
      }

      return failureAck({
        quizId: message.quizId,
        requestId: message.requestId,
        idempotencyKey: message.idempotencyKey,
        command: message.command,
        serverTime: isoTime(finishedAt),
        replayed: false,
        error: execution.error,
      });
    } catch (error) {
      logger.warn("Pulse command execution threw; checking reconciliation", {
        operation: "pulse_command_execute",
        command: message.command,
        errorName: error instanceof Error ? error.name : "UnknownError",
      });
      const reconciled = await tryReconcile({
        key,
        ownerToken,
        payloadHash,
        message,
        actor,
      });
      if (reconciled) return reconciled;
      await store
        .markUncertain({
          key,
          ownerToken,
          payloadHash,
          updatedAt: now(),
          retentionSeconds,
        })
        .catch(() => false);
      return failureAck({
        quizId: message.quizId,
        requestId: message.requestId,
        idempotencyKey: message.idempotencyKey,
        command: message.command,
        serverTime: isoTime(now()),
        error: makePulseRealtimeError(
          "PULSE_COMMAND_UNCERTAIN",
          "Could not confirm whether this command completed. Refresh snapshot before retrying.",
        ),
      });
    }
  };
}
