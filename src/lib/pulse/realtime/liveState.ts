import { createHash, randomUUID } from "node:crypto";

import {
  APPLY_RESULTS,
  type Contribution,
  type PulseChart,
} from "../aggregates";

import type {
  PulseCommandExecutionContext,
  PulseCommandExecutionResult,
  PulseReconcileResult,
} from "./commandHandler";
import {
  getRedisWithTimeout,
  PULSE_IDEMPOTENCY_DEFAULTS,
  type PulseStoredOutcome,
} from "./idempotencyStore";
import type { PulseSourceEvent, PulseSourceQuizState } from "./projector";
import {
  hashCommandPayload,
  makePulseRealtimeError,
  pulseEventTypeSchema,
  pulseIdSchema,
  pulseRealtimeQuizStatusSchema,
  pulseVersionSchema,
  type PulseVerifiedActor,
  type PulseRealtimeError,
} from "./protocol";

export async function liveRedis() {
  const { client, signal } = await getRedisWithTimeout(
    PULSE_IDEMPOTENCY_DEFAULTS.redisTimeoutMs,
  );
  return client.withAbortSignal(signal);
}

type Content = Omit<
  PulseSourceQuizState,
  "quizId" | "version" | "serverTime" | "presenterLease"
>;
type Operation = {
  quizId: string;
  actor: PulseVerifiedActor;
  command: string;
  idempotencyKey: string;
};
type Receipt = { payloadHash: string; outcome: PulseStoredOutcome };

export type PresenterLease = {
  hostId: string;
  ownershipId: string;
  expiresAt: number;
};
export type PresenterFence = {
  lease: PresenterLease | null;
  connected?: { actorId: string; connectionId: string };
  targetActorId?: string;
  absentActorId?: string;
  unexpired?: boolean;
};
export type PulseDurableIntent = {
  id: string;
  baseVersion: number;
  deadline: number;
  previousLease: PresenterLease | null;
  lease: PresenterLease | null;
  next: Content;
  event: PulseSourceEvent;
  actor: PulseVerifiedActor;
  command: string;
  targetActorId?: string;
  revokeHost?: { id: string; email: string };
  receiptKey: string;
  receipt: Receipt;
  previousDecisionId: string | null;
};
export type PulseDurableStore = {
  revision(quizId: string): Promise<string | null>;
  commit(intent: PulseDurableIntent): Promise<void>;
  resolve(
    intent: PulseDurableIntent,
    allowAbort: boolean,
  ): Promise<"committed" | "aborted" | "pending">;
};

export type PulseChange = {
  expectedVersion?: number;
  patch: Partial<Content>;
  event: Pick<
    PulseSourceEvent,
    "type" | "audience" | "targetActorId" | "payload"
  >;
  result?: Record<string, unknown>;
  durable?: {
    fence: PresenterFence;
    lease: PresenterLease | null;
    revokeHost?: { id: string; email: string };
  };
};

const INITIALIZE = `
if redis.call('EXISTS', KEYS[1]) == 1 then return 0 end
redis.call('HSET', KEYS[1], 'version', ARGV[1], 'source', ARGV[2])
return 1`;

// Keep source JSON opaque: Lua cjson round-tripping can turn empty arrays into objects.
// Compare and swap also protects against a stale reducer outside the process queue.
const COMMIT = `
local pending = redis.call('HGET', KEYS[1], 'pending')
if pending and pending ~= '' then return 0 end
local receipt = redis.call('GET', KEYS[2])
if receipt then return receipt end
if redis.call('HGET', KEYS[1], 'version') ~= ARGV[1] then return 0 end
redis.call('HSET', KEYS[1], 'version', ARGV[2], 'source', ARGV[3])
redis.call('HDEL', KEYS[1], 'resultsInvalidated')
redis.call('SET', KEYS[2], ARGV[4], 'EX', ARGV[5])
return 1`;

const RESERVE = `
local pending = redis.call('HGET', KEYS[1], 'pending')
if pending and pending ~= '' then return 0 end
local receipt = redis.call('GET', KEYS[2])
if receipt then return receipt end
if redis.call('HGET', KEYS[1], 'version') ~= ARGV[1] then return 0 end
if (redis.call('GET', KEYS[3]) or '') ~= ARGV[2] then return 0 end
local now = tonumber(ARGV[3])
if ARGV[4] ~= '' and tonumber(ARGV[4]) <= now then return 0 end
if ARGV[5] ~= '' and tonumber(redis.call('ZSCORE', KEYS[4], ARGV[5]) or '0') <= now then return 0 end
if ARGV[6] == '1' and redis.call('ZCOUNT', KEYS[5], '(' .. ARGV[3], '+inf') == 0 then return 0 end
if ARGV[7] == '1' and redis.call('ZCOUNT', KEYS[6], '(' .. ARGV[3], '+inf') ~= 0 then return 0 end
redis.call('HSET', KEYS[1], 'pending', ARGV[8])
return 1`;

const FINALIZE = `
local pending = redis.call('HGET', KEYS[1], 'pending')
if not pending or pending == '' or cjson.decode(pending).id ~= ARGV[1] then return 0 end
if redis.call('HGET', KEYS[1], 'version') ~= ARGV[2] then return 0 end
local lock = redis.call('GET', KEYS[3]) or ''
if lock ~= ARGV[3] and lock ~= ARGV[4] then return 0 end
if ARGV[4] == '' then redis.call('DEL', KEYS[3])
else redis.call('SET', KEYS[3], ARGV[4]) end
redis.call('SET', KEYS[2], ARGV[5], 'EX', ARGV[6])
redis.call('HDEL', KEYS[1], 'resultsInvalidated')
redis.call('HSET', KEYS[1], 'version', ARGV[7], 'source', ARGV[8], 'pending', '')
return 1`;

const ABORT = `
local pending = redis.call('HGET', KEYS[1], 'pending')
if pending and pending ~= '' and cjson.decode(pending).id == ARGV[1] then
  return redis.call('HDEL', KEYS[1], 'pending')
end
return 0`;

const READ = `
local state = redis.call('HMGET', KEYS[1], 'pending', 'version', 'source')
return {state[1], state[2], state[3], redis.call('GET', KEYS[2])}`;

const READ_RECEIPT = `
local pending = redis.call('HGET', KEYS[1], 'pending')
if pending and pending ~= '' then return false end
return redis.call('GET', KEYS[2])`;

const PRESENCE = `
local pending = redis.call('HGET', KEYS[1], 'pending')
if pending and pending ~= '' then return 0 end
redis.call('ZREMRANGEBYSCORE', KEYS[2], '-inf', ARGV[2])
if ARGV[3] == '' then redis.call('ZREM', KEYS[2], ARGV[1])
else
  if ARGV[4] == '1' and not redis.call('ZSCORE', KEYS[2], ARGV[1]) then return -1 end
  redis.call('ZADD', KEYS[2], ARGV[3], ARGV[1])
  redis.call('PEXPIREAT', KEYS[2], ARGV[3], 'GT')
  if redis.call('PTTL', KEYS[2]) == -1 then redis.call('PEXPIREAT', KEYS[2], ARGV[3]) end
end
return 1`;

const RENEW = `
local pending = redis.call('HGET', KEYS[1], 'pending')
if pending and pending ~= '' then return 0 end
local lock = redis.call('GET', KEYS[2])
if not lock then return 0 end
local lease = cjson.decode(lock)
if lease.hostId ~= ARGV[1] or lease.ownershipId ~= ARGV[2] then return 0 end
local now = tonumber(ARGV[4])
if lease.expiresAt <= now or tonumber(redis.call('ZSCORE', KEYS[3], ARGV[3]) or '0') <= now then return 0 end
if lease.expiresAt < tonumber(ARGV[5]) then redis.call('SET', KEYS[2], ARGV[6]) end
return 1`;

export class PulseTransitionPending extends Error {}
export class PulseDurableRejected extends Error {
  constructor(readonly error: PulseRealtimeError) {
    super(error.message);
  }
}

function reject(
  code:
    | "PULSE_VERSION_CONFLICT"
    | "PULSE_IDEMPOTENCY_CONFLICT"
    | "PULSE_QUIZ_NOT_FOUND",
) {
  return {
    ok: false,
    committed: false,
    error: makePulseRealtimeError(
      code,
      {
        PULSE_VERSION_CONFLICT: "Quiz state changed. Refresh the snapshot.",
        PULSE_IDEMPOTENCY_CONFLICT:
          "This key was used with a different payload.",
        PULSE_QUIZ_NOT_FOUND: "Pulse quiz not found.",
      }[code],
    ),
  } as const;
}

/**
 * Key root shared by every Redis key of one live quiz. The braces form a Redis
 * hash tag, so a Lua script may touch the state and other per-quiz keys together.
 */
export function pulseLiveKeyRoot(quizId: string, keyPrefix = "pulse") {
  return `${keyPrefix}:{${pulseIdSchema.parse(quizId)}}`;
}

/** Redis hash holding a live quiz's `version` and opaque `source` JSON. */
export function pulseLiveStateKey(quizId: string, keyPrefix = "pulse") {
  return pulseLiveKeyRoot(quizId, keyPrefix) + ":state";
}

export function createPulseLiveState(options: {
  deliverEvent: (event: PulseSourceEvent) => unknown;
  requireSnapshot: (quizId: string) => void;
  keyPrefix?: string;
  now?: () => number;
  durable?: PulseDurableStore;
}) {
  const clock = options.now ?? Date.now;
  const now = () => new Date(clock()).toISOString();
  const root = (id: string) => pulseLiveKeyRoot(id, options.keyPrefix);
  const stateKey = (id: string) => pulseLiveStateKey(id, options.keyPrefix);
  const lockKey = (id: string) => root(id) + ":presenter";
  const presenceKey = (id: string, actorId?: string) =>
    root(id) + ":presence:" + (actorId ?? "");
  const encodeLease = (lease: PresenterLease | null) =>
    lease ? JSON.stringify(lease) : "";
  function receiptKey(op: Operation) {
    const scope = [op.actor.kind, op.actor.id, op.command, op.idempotencyKey];
    const digest = createHash("sha256")
      .update(JSON.stringify(scope))
      .digest("hex");
    return root(op.quizId) + ":commit:" + digest;
  }

  // A single Socket.IO process owns fan-out. Keep publication inside each quiz's
  // queue so async command acknowledgements cannot reorder committed events.
  const tails = new Map<string, Promise<void>>();
  function serialize<T>(id: string, run: () => Promise<T>): Promise<T> {
    const result = (tails.get(id) ?? Promise.resolve()).then(run);
    const tail = result.then(cleanup, cleanup);
    function cleanup() {
      if (tails.get(id) === tail) tails.delete(id);
    }
    tails.set(id, tail);
    return result;
  }

  async function initialize(id: string, content: Content, version = 0) {
    pulseRealtimeQuizStatusSchema.parse(content.status);
    const redis = await liveRedis();
    return (
      (await redis.eval(INITIALIZE, {
        keys: [stateKey(id)],
        arguments: [
          String(pulseVersionSchema.parse(version)),
          JSON.stringify(content),
        ],
      })) === 1
    );
  }

  async function read(quizId: string) {
    return (await (
      await liveRedis()
    ).eval(READ, {
      keys: [stateKey(quizId), lockKey(quizId)],
      arguments: [],
    })) as [string | null, string | null, string | null, string | null];
  }

  async function finalize(intent: PulseDurableIntent, recovered: boolean) {
    const { quizId, version } = intent.event;
    const result = await (
      await liveRedis()
    ).eval(FINALIZE, {
      keys: [stateKey(quizId), intent.receiptKey, lockKey(quizId)],
      arguments: [
        intent.id,
        String(intent.baseVersion),
        encodeLease(intent.previousLease),
        encodeLease(intent.lease),
        JSON.stringify(intent.receipt),
        String(PULSE_IDEMPOTENCY_DEFAULTS.retentionSeconds),
        String(version),
        JSON.stringify(intent.next),
      ],
    });
    if (result !== 1) return false;
    if (recovered) options.requireSnapshot(quizId);
    try {
      await options.deliverEvent(intent.event);
    } catch {
      options.requireSnapshot(quizId);
    }
    return true;
  }

  async function recoverPending(quizId: string, abortIntentId?: string) {
    const [pending] = await read(quizId);
    if (!pending) return;
    const intent: PulseDurableIntent = JSON.parse(pending);
    const decision = await options.durable?.resolve(
      intent,
      abortIntentId === intent.id || clock() >= intent.deadline,
    );
    if (decision === "committed") {
      await finalize(intent, true);
    } else if (decision === "aborted") {
      await (
        await liveRedis()
      ).eval(ABORT, {
        keys: [stateKey(quizId)],
        arguments: [intent.id],
      });
    }
    const [remaining] = await read(quizId);
    if (remaining)
      throw new PulseTransitionPending("Pulse transition is pending");
  }

  async function loadQuizState(
    quizId: string,
    actorId?: string,
  ): Promise<PulseSourceQuizState | null> {
    await recoverPending(quizId);
    const redis = await liveRedis();
    const [
      version,
      source,
      chart,
      showScore,
      invalidated,
      pending,
      lock,
      totals,
    ] = (await redis.eval(
      `
      local state = redis.call('HMGET', KEYS[1], 'version', 'source', 'chart', 'showParticipantScore', 'resultsInvalidated', 'pending')
      state[7] = redis.call('GET', KEYS[3])
      if ARGV[1] ~= '' and state[4] == '1' and state[2] then
        state[8] = {}
        for _, p in ipairs(cjson.decode(state[2]).participants or {}) do
          if p.actorId == ARGV[1] and not p.removed and not p.blocked then
            local score = redis.call('ZSCORE', KEYS[2], p.participantId)
            if score then state[8] = {p.participantId, score} end
            break
          end
        end
      end
      return state
    `,
      {
        keys: [stateKey(quizId), leaderboardKey(quizId), lockKey(quizId)],
        arguments: [actorId ?? ""],
      },
    )) as [
      string | null,
      string | null,
      string | null,
      string | null,
      string | null,
      string | null,
      string | null,
      string[]?,
    ];
    if (pending)
      throw new PulseTransitionPending("Pulse transition is pending");
    if (version === null && source === null) return null;
    if (!source || !version) throw new Error("Incomplete Pulse state");
    const state: Content = JSON.parse(source);
    if (invalidated) delete state.presenterResults;
    if (showScore !== null) state.showParticipantScore = showScore === "1";
    if (totals && state.participants) {
      for (const participant of state.participants)
        participant.score =
          participant.participantId === totals[0]
            ? Number(totals[1]) / 100
            : undefined;
    }
    if (
      state.aggregates?.slideId &&
      state.aggregates.slideId !== state.activeSlideId
    )
      delete state.aggregates;
    if (chart) {
      const aggregates: PulseChart = JSON.parse(chart);
      if (aggregates.slideId === state.activeSlideId)
        state.aggregates = aggregates;
    }
    pulseRealtimeQuizStatusSchema.parse(state.status);
    return {
      ...state,
      quizId,
      version: pulseVersionSchema.parse(Number(version)),
      serverTime: now(),
      ...(lock ? { presenterLease: JSON.parse(lock) as PresenterLease } : {}),
    };
  }

  async function setPresence(input: {
    quizId: string;
    actorId: string;
    connectionId: string;
    expiresAt?: number;
    refresh?: boolean;
  }) {
    await recoverPending(input.quizId);
    return (
      (await (
        await liveRedis()
      ).eval(PRESENCE, {
        keys: [
          stateKey(input.quizId),
          presenceKey(input.quizId, input.actorId),
        ],
        arguments: [
          input.connectionId,
          String(clock()),
          input.expiresAt === undefined ? "" : String(input.expiresAt),
          input.refresh ? "1" : "0",
        ],
      })) === 1
    );
  }

  async function renew(
    quizId: string,
    lease: PresenterLease,
    connectionId: string,
  ) {
    await recoverPending(quizId);
    return (
      (await (
        await liveRedis()
      ).eval(RENEW, {
        keys: [
          stateKey(quizId),
          lockKey(quizId),
          presenceKey(quizId, lease.hostId),
        ],
        arguments: [
          lease.hostId,
          lease.ownershipId,
          connectionId,
          String(clock()),
          String(lease.expiresAt),
          encodeLease(lease),
        ],
      })) === 1
    );
  }

  async function readReceipt(op: Operation) {
    return (await (
      await liveRedis()
    ).eval(READ_RECEIPT, {
      keys: [stateKey(op.quizId), receiptKey(op)],
      arguments: [],
    })) as string | null;
  }

  async function reconcile(
    op: Operation & { payloadHash: string },
  ): Promise<PulseReconcileResult> {
    await recoverPending(op.quizId);
    const raw = await readReceipt(op);
    if (!raw) return { found: false };
    const receipt: Receipt = JSON.parse(raw);
    if (receipt.payloadHash !== op.payloadHash) return { found: false };
    return { found: true, outcome: receipt.outcome };
  }

  function commit<T extends Record<string, unknown>>(
    op: PulseCommandExecutionContext<T>,
    reduce: (
      state: Readonly<PulseSourceQuizState>,
    ) => PulseChange | PulseRealtimeError | null,
    checkExpectedVersion = true,
  ): Promise<PulseCommandExecutionResult> {
    return serialize(
      op.quizId,
      async (): Promise<PulseCommandExecutionResult> => {
        const redis = await liveRedis();
        const key = receiptKey(op);
        const payloadHash = hashCommandPayload(
          op.command,
          op.payload,
          op.expectedVersion,
        );
        function replay(raw: string): PulseCommandExecutionResult {
          const receipt: Receipt = JSON.parse(raw);
          if (receipt.payloadHash !== payloadHash)
            return reject("PULSE_IDEMPOTENCY_CONFLICT");
          return {
            ok: true,
            version: receipt.outcome.version,
            result: receipt.outcome.result,
          };
        }
        let current: PulseSourceQuizState | null;
        try {
          current = await loadQuizState(op.quizId);
        } catch (error) {
          if (!(error instanceof PulseTransitionPending)) throw error;
          return {
            ok: false,
            committed: false,
            error: makePulseRealtimeError(
              "PULSE_COMMAND_IN_PROGRESS",
              "A quiz transition is pending.",
            ),
          };
        }
        const prior = await readReceipt(op);
        if (prior) return replay(prior);
        if (!current) return reject("PULSE_QUIZ_NOT_FOUND");
        const {
          quizId,
          version: previous,
          serverTime,
          presenterLease,
          ...content
        } = current;
        if (
          checkExpectedVersion &&
          op.expectedVersion !== undefined &&
          op.expectedVersion !== previous
        ) {
          return reject("PULSE_VERSION_CONFLICT");
        }
        const change = reduce(current);
        if (!change) return reject("PULSE_VERSION_CONFLICT");
        if ("code" in change)
          return { ok: false, committed: false, error: change };
        if (
          change.expectedVersion !== undefined &&
          change.expectedVersion !== previous
        )
          return reject("PULSE_VERSION_CONFLICT");
        const next = { ...content, ...change.patch };
        if (
          next.activeSlideId !== current.activeSlideId &&
          change.patch.presenterResults === undefined
        )
          delete next.presenterResults;
        if (
          next.activeSlideId !== current.activeSlideId &&
          change.patch.aggregates === undefined
        )
          delete next.aggregates;
        pulseRealtimeQuizStatusSchema.parse(next.status);
        pulseEventTypeSchema.parse(change.event.type);
        const version = pulseVersionSchema.parse(previous + 1);
        const event = {
          ...change.event,
          quizId,
          version,
          serverTime,
          eventId: randomUUID(),
        };
        const outcome = { version, serverTime, result: change.result };
        if (change.durable && options.durable) {
          const { fence, lease } = change.durable;
          const intent: PulseDurableIntent = {
            id: randomUUID(),
            actor: op.actor,
            command: op.command,
            baseVersion: previous,
            deadline: clock() + 15_000,
            previousLease: presenterLease ?? null,
            lease,
            next,
            event,
            ...(fence.targetActorId
              ? { targetActorId: fence.targetActorId }
              : {}),
            ...(change.durable.revokeHost
              ? { revokeHost: change.durable.revokeHost }
              : {}),
            receiptKey: key,
            receipt: { payloadHash, outcome },
            previousDecisionId: await options.durable.revision(quizId),
          };
          const result = await redis.eval(RESERVE, {
            keys: [
              stateKey(quizId),
              key,
              lockKey(quizId),
              presenceKey(quizId, fence.connected?.actorId),
              presenceKey(quizId, fence.targetActorId),
              presenceKey(quizId, fence.absentActorId),
            ],
            arguments: [
              String(previous),
              encodeLease(fence.lease),
              String(clock()),
              fence.unexpired && fence.lease
                ? String(fence.lease.expiresAt)
                : "",
              fence.connected?.connectionId ?? "",
              fence.targetActorId ? "1" : "0",
              fence.absentActorId ? "1" : "0",
              JSON.stringify(intent),
            ],
          });
          if (typeof result === "string") return replay(result);
          if (result !== 1) return reject("PULSE_VERSION_CONFLICT");
          try {
            await options.durable.commit(intent);
          } catch (error) {
            if (error instanceof PulseDurableRejected) {
              await recoverPending(quizId, intent.id);
              const committed = await readReceipt(op);
              return committed
                ? replay(committed)
                : { ok: false, committed: false, error: error.error };
            }
            throw error;
          }
          if (await finalize(intent, false))
            return { ok: true, version, result: change.result };
          const committed = await readReceipt(op);
          if (!committed)
            throw new PulseTransitionPending("Pulse transition is pending");
          return replay(committed);
        }
        if (change.durable) throw new Error("Missing Pulse durable store");
        const args = [
          String(previous),
          String(version),
          JSON.stringify(next),
          JSON.stringify({ payloadHash, outcome }),
          String(PULSE_IDEMPOTENCY_DEFAULTS.retentionSeconds),
        ];
        try {
          const result = await redis.eval(COMMIT, {
            keys: [stateKey(quizId), key],
            arguments: args,
          });
          if (typeof result === "string") return replay(result);
          if (result !== 1) return reject("PULSE_VERSION_CONFLICT");
          await options.deliverEvent(event);
        } catch (error) {
          // An interrupted EVAL reply can mean the write committed. 4.1 reconciles
          // against the receipt; clients recover via a newly authorized snapshot.
          options.requireSnapshot(quizId);
          throw error;
        }
        return { ok: true, version, result: change.result };
      },
    );
  }

  function commitResults(
    quizId: string,
    chart: PulseChart,
    entries: readonly Contribution[],
    final?: { floorCents: number | null; showParticipantScore: boolean },
  ) {
    return serialize(quizId, async () => {
      const redis = await liveRedis();
      try {
        const result = (await redis.eval(
          `local pending = redis.call('HGET', KEYS[1], 'pending')
if pending and pending ~= '' then return redis.error_reply('Pulse presenter transition pending') end
${APPLY_RESULTS}`,
          {
            keys: [
              stateKey(quizId),
              resultKey(quizId, chart.slideId),
              leaderboardKey(quizId),
              root(quizId) + ":totals",
            ],
            arguments: [
              JSON.stringify(chart),
              JSON.stringify(entries.map((entry) => JSON.stringify(entry))),
              final ? "1" : "0",
              String(final?.floorCents ?? ""),
              final?.showParticipantScore ? "1" : "0",
            ],
          },
        )) as [number, string, string, number] | null;
        if (!result) return false;
        const [version, payload, scores, invalidated] = result;
        const personalScores: Record<string, string> = JSON.parse(scores);
        options.deliverEvent({
          quizId,
          version,
          serverTime: now(),
          eventId: randomUUID(),
          type: "quiz.aggregates.updated",
          audience:
            invalidated || Object.keys(personalScores).length
              ? "base"
              : "hosts",
          resultsInvalidated: invalidated === 1,
          personalScores,
          payload: JSON.parse(payload),
        });
        return true;
      } catch (error) {
        options.requireSnapshot(quizId);
        throw error;
      }
    });
  }

  const leaderboardKey = (quizId: string) => root(quizId) + ":leaderboard";
  const resultKey = (quizId: string, slideId: string) =>
    root(quizId) + ":aggregates:" + pulseIdSchema.parse(slideId);
  async function readScore(
    quizId: string,
    slideId: string,
    participantId: string,
  ) {
    const redis = await liveRedis();
    const raw = await redis.hGet(
      resultKey(quizId, slideId),
      "p:" + pulseIdSchema.parse(participantId),
    );
    if (!raw) return null;
    const { revision, score } = JSON.parse(raw) as Contribution;
    return score ? { revision, ...score } : null;
  }
  async function readChart(quizId: string, slideId: string) {
    const redis = await liveRedis();
    const raw = await redis.hGet(resultKey(quizId, slideId), "chart");
    return raw ? (JSON.parse(raw) as PulseChart) : null;
  }

  async function finalized(quizId: string, slideId: string) {
    const redis = await liveRedis();
    return (await redis.hGet(resultKey(quizId, slideId), "finalized")) === "1";
  }

  return {
    initialize,
    loadQuizState,
    commit,
    reconcile,
    setPresence,
    renew,
    commitResults,
    readScore,
    leaderboardKey,
    finalized,
    readChart,
  };
}
