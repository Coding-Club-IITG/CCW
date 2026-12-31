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
} from "./protocol";

export async function liveRedis() {
  const { client, signal } = await getRedisWithTimeout(
    PULSE_IDEMPOTENCY_DEFAULTS.redisTimeoutMs,
  );
  return client.withAbortSignal(signal);
}

type Content = Omit<PulseSourceQuizState, "quizId" | "version" | "serverTime">;
type Operation = {
  quizId: string;
  actor: PulseVerifiedActor;
  command: string;
  idempotencyKey: string;
};
type Receipt = { payloadHash: string; outcome: PulseStoredOutcome };

export type PulseChange = {
  expectedVersion?: number;
  patch: Partial<Content>;
  event: Pick<
    PulseSourceEvent,
    "type" | "audience" | "targetActorId" | "payload"
  >;
  result?: Record<string, unknown>;
};

const INITIALIZE = `
if redis.call('EXISTS', KEYS[1]) == 1 then return 0 end
redis.call('HSET', KEYS[1], 'version', ARGV[1], 'source', ARGV[2])
return 1`;

// Keep source JSON opaque: Lua cjson round-tripping can turn empty arrays into objects.
// Compare and swap also protects against a stale reducer outside the process queue.
const COMMIT = `
local receipt = redis.call('GET', KEYS[2])
if receipt then return receipt end
if redis.call('HGET', KEYS[1], 'version') ~= ARGV[1] then return 0 end
redis.call('HSET', KEYS[1], 'version', ARGV[2], 'source', ARGV[3])
redis.call('HDEL', KEYS[1], 'resultsInvalidated')
redis.call('SET', KEYS[2], ARGV[4], 'EX', ARGV[5])
return 1`;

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
  deliverEvent: (event: PulseSourceEvent) => void;
  requireSnapshot: (quizId: string) => void;
  keyPrefix?: string;
  now?: () => number;
}) {
  const now = () => new Date((options.now ?? Date.now)()).toISOString();
  const root = (id: string) => pulseLiveKeyRoot(id, options.keyPrefix);
  const stateKey = (id: string) => pulseLiveStateKey(id, options.keyPrefix);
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

  async function loadQuizState(
    quizId: string,
    actorId?: string,
  ): Promise<PulseSourceQuizState | null> {
    const redis = await liveRedis();
    const [version, source, chart, showScore, invalidated, totals] = actorId
      ? ((await redis.eval(
          `
      local state = redis.call('HMGET', KEYS[1], 'version', 'source', 'chart', 'showParticipantScore', 'resultsInvalidated')
      if state[4] == '1' and state[2] then
        state[6] = {}
        for _, p in ipairs(cjson.decode(state[2]).participants or {}) do
          if p.actorId == ARGV[1] and not p.removed and not p.blocked then
            local score = redis.call('ZSCORE', KEYS[2], p.participantId)
            if score then state[6] = {p.participantId, score} end
            break
          end
        end
      end
      return state
    `,
          {
            keys: [stateKey(quizId), leaderboardKey(quizId)],
            arguments: [actorId],
          },
        )) as [
          string | null,
          string | null,
          string | null,
          string | null,
          string | null,
          string[]?,
        ])
      : await redis.hmGet(stateKey(quizId), [
          "version",
          "source",
          "chart",
          "showParticipantScore",
          "resultsInvalidated",
        ]);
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
    };
  }

  async function reconcile(
    op: Operation & { payloadHash: string },
  ): Promise<PulseReconcileResult> {
    const redis = await liveRedis();
    const raw = await redis.get(receiptKey(op));
    if (!raw) return { found: false };
    const receipt: Receipt = JSON.parse(raw);
    if (receipt.payloadHash !== op.payloadHash) return { found: false };
    return { found: true, outcome: receipt.outcome };
  }

  function commit<T extends Record<string, unknown>>(
    op: PulseCommandExecutionContext<T>,
    reduce: (state: Readonly<PulseSourceQuizState>) => PulseChange | null,
  ): Promise<PulseCommandExecutionResult> {
    return serialize(
      op.quizId,
      async (): Promise<PulseCommandExecutionResult> => {
        const redis = await liveRedis();
        const key = receiptKey(op);
        const payloadHash = hashCommandPayload(op.command, op.payload);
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
        const prior = await redis.get(key);
        if (prior) return replay(prior);
        const current = await loadQuizState(op.quizId);
        if (!current) return reject("PULSE_QUIZ_NOT_FOUND");
        const { quizId, version: previous, serverTime, ...content } = current;
        if (
          op.expectedVersion !== undefined &&
          op.expectedVersion !== previous
        ) {
          return reject("PULSE_VERSION_CONFLICT");
        }
        const change = reduce(current);
        if (
          !change ||
          (change.expectedVersion !== undefined &&
            change.expectedVersion !== previous)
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
          options.deliverEvent(event);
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
        const result = (await redis.eval(APPLY_RESULTS, {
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
        })) as [number, string, string, number] | null;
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
    commitResults,
    readScore,
    leaderboardKey,
    finalized,
    readChart,
  };
}

export function pulseLiveKeyRoot(quizId: string, keyPrefix = "pulse") {
  return `${keyPrefix}:{${pulseIdSchema.parse(quizId)}}`;
}
