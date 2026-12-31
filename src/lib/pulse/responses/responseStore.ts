import { createHash } from "node:crypto";

import {
  getRedisWithTimeout,
  PULSE_IDEMPOTENCY_DEFAULTS,
} from "@/lib/pulse/realtime/idempotencyStore";
import {
  pulseLiveKeyRoot,
  pulseLiveStateKey,
} from "@/lib/pulse/realtime/liveState";
import type {
  PulseResponseEntry,
  PulseSubmitScriptCode,
} from "@/lib/pulse/responses/submission";

/* ---------- Keys ---------- */
// Every key shares the quiz's hash tag (see `pulseLiveKeyRoot`), so the scripts
// below can read the live state and write responses atomically.

export function pulseResponsesKey(
  quizId: string,
  slideId: string,
  keyPrefix?: string,
) {
  return `${pulseLiveKeyRoot(quizId, keyPrefix)}:responses:${encodeURIComponent(slideId)}`;
}

/** Close record of a slide: once it exists, no answer for that slide is written. */
export function pulseResponsesCloseKey(
  quizId: string,
  slideId: string,
  keyPrefix?: string,
) {
  return `${pulseResponsesKey(quizId, slideId, keyPrefix)}:close`;
}

function rateLimitKey(quizId: string, actorKey: string, keyPrefix?: string) {
  const digest = createHash("sha256").update(actorKey).digest("hex");
  return `${pulseLiveKeyRoot(quizId, keyPrefix)}:ratelimit:submit:${digest}`;
}

/* ---------- Scripts ---------- */

// Mirrors `evaluateAnswerWindow` (same checks, same order), then applies the edit
// policy and the stale-revision check, then writes. Redis runs a script without
// interleaving, so a close, pause or slide change either happens entirely before
// this check or entirely after this write.
const SUBMIT = `
local function nn(v) if v == cjson.null then return nil end return v end
local raw = redis.call('HGET', KEYS[1], 'source')
if not raw then return {'NOT_FOUND'} end
local s = cjson.decode(raw)
local w = nn(s.answerWindow)
local slideId = ARGV[1]
local generation = tonumber(ARGV[2])
local receivedAt = tonumber(ARGV[3])
if s.status == 'paused' or (w and w.paused == true) then return {'PAUSED'} end
if s.status ~= 'live' then return {'CLOSED'} end
if (not w) or nn(s.activeSlideId) ~= slideId or w.slideId ~= slideId
  or tonumber(w.generation) ~= generation then return {'SLIDE_CHANGED'} end
if redis.call('EXISTS', KEYS[3]) == 1 or w.responsesOpen ~= true then return {'CLOSED'} end
local qd = nn(w.questionDeadlineAt)
if qd and receivedAt >= tonumber(qd) then return {'EXPIRED'} end
local od = nn(w.overallDeadlineAt)
if od and receivedAt >= tonumber(od) then return {'EXPIRED'} end
local participantId = ARGV[4]
local baseRevision = tonumber(ARGV[5])
local prevRaw = redis.call('HGET', KEYS[2], participantId)
local revision = 0
local firstReceivedAt = receivedAt
if prevRaw then
  local prev = cjson.decode(prevRaw)
  if prev.idempotencyKey == ARGV[7] and prev.payloadHash == ARGV[8] then
    return {'DUPLICATE', prevRaw}
  end
  if prev.locked == true or w.allowAnswerEditing ~= true then return {'ALREADY_SUBMITTED'} end
  if tonumber(prev.revision) ~= baseRevision then return {'STALE_REVISION'} end
  revision = tonumber(prev.revision)
  firstReceivedAt = tonumber(prev.firstReceivedAt)
elseif baseRevision ~= 0 then
  return {'STALE_REVISION'}
end
local entry = cjson.encode({
  participantId = participantId,
  slideId = slideId,
  generation = generation,
  selectedOptions = cjson.decode(ARGV[6]),
  revision = revision + 1,
  receivedAt = receivedAt,
  firstReceivedAt = firstReceivedAt,
  remainingActiveMs = qd and (tonumber(qd) - receivedAt) or nil,
  questionDurationMs = nn(w.questionDurationMs),
  locked = w.allowAnswerEditing ~= true,
  idempotencyKey = ARGV[7],
  payloadHash = ARGV[8],
})
redis.call('HSET', KEYS[2], participantId, entry)
return {'ACCEPTED', entry, prevRaw or ''}`;

const CLOSE = `
local function nn(v) if v == cjson.null then return nil end return v end
if redis.call('EXISTS', KEYS[2]) == 1 then return 'ALREADY' end
local raw = redis.call('HGET', KEYS[1], 'source')
if raw then
  local w = nn(cjson.decode(raw).answerWindow)
  if w and w.slideId == ARGV[1] and tonumber(w.generation) ~= tonumber(ARGV[2]) then
    return 'STALE'
  end
end
redis.call('HSET', KEYS[2], 'status', 'locked', 'reason', ARGV[3],
  'closedAt', ARGV[4], 'generation', ARGV[2])
return 'CLOSED'`;

// Close records move locked -> scoring -> finalized. A claim lets exactly one
// caller hand the final answers to scoring; an abandoned claim expires.
const CLAIM = `
local st = redis.call('HGET', KEYS[1], 'status')
if not st then return 'MISSING' end
if st == 'finalized' then return 'DONE' end
if st == 'scoring' and tonumber(redis.call('HGET', KEYS[1], 'claimExpiresAt')) > tonumber(ARGV[2]) then
  return 'BUSY'
end
redis.call('HSET', KEYS[1], 'status', 'scoring', 'claimToken', ARGV[1],
  'claimExpiresAt', tostring(tonumber(ARGV[2]) + tonumber(ARGV[3])))
return 'CLAIMED'`;

const FINISH = `
if redis.call('HGET', KEYS[1], 'claimToken') ~= ARGV[1] then return 0 end
redis.call('HSET', KEYS[1], 'status', 'finalized', 'respondents', ARGV[2], 'finalizedAt', ARGV[3])
redis.call('HDEL', KEYS[1], 'claimToken', 'claimExpiresAt')
return 1`;

const RELEASE = `
if redis.call('HGET', KEYS[1], 'claimToken') ~= ARGV[1] then return 0 end
redis.call('HSET', KEYS[1], 'status', 'locked')
redis.call('HDEL', KEYS[1], 'claimToken', 'claimExpiresAt')
return 1`;

const CONSUME = `
local n = redis.call('INCR', KEYS[1])
if n == 1 then redis.call('PEXPIRE', KEYS[1], ARGV[2]) end
if n > tonumber(ARGV[1]) then return 0 end
return 1`;

/* ---------- Store ---------- */

export type PulseCloseRecord = {
  status: "locked" | "scoring" | "finalized";
  reason: string;
  closedAt: number;
  generation: number;
  respondents?: number;
};

export function parsePulseResponseEntry(raw: string): PulseResponseEntry {
  const value = JSON.parse(raw) as PulseResponseEntry;
  return {
    ...value,
    remainingActiveMs: value.remainingActiveMs ?? null,
    questionDurationMs: value.questionDurationMs ?? null,
  };
}

export type PulseResponseStore = ReturnType<typeof createPulseResponseStore>;

export function createPulseResponseStore(
  options: { keyPrefix?: string; timeoutMs?: number } = {},
) {
  const { keyPrefix } = options;
  const timeoutMs =
    options.timeoutMs ?? PULSE_IDEMPOTENCY_DEFAULTS.redisTimeoutMs;

  async function redis() {
    const { client, signal } = await getRedisWithTimeout(timeoutMs);
    return client.withAbortSignal(signal);
  }

  async function loadState(quizId: string): Promise<unknown | null> {
    const source = await (
      await redis()
    ).hGet(pulseLiveStateKey(quizId, keyPrefix), "source");
    return source ? JSON.parse(source) : null;
  }

  async function submit(input: {
    quizId: string;
    slideId: string;
    generation: number;
    receivedAt: number;
    participantId: string;
    baseRevision: number;
    selectedOptions: number[];
    idempotencyKey: string;
    payloadHash: string;
  }): Promise<{
    code: PulseSubmitScriptCode;
    entry?: PulseResponseEntry;
    previous?: PulseResponseEntry | null;
  }> {
    const reply = (await (
      await redis()
    ).eval(SUBMIT, {
      keys: [
        pulseLiveStateKey(input.quizId, keyPrefix),
        pulseResponsesKey(input.quizId, input.slideId, keyPrefix),
        pulseResponsesCloseKey(input.quizId, input.slideId, keyPrefix),
      ],
      arguments: [
        input.slideId,
        String(input.generation),
        String(input.receivedAt),
        input.participantId,
        String(input.baseRevision),
        JSON.stringify(input.selectedOptions),
        input.idempotencyKey,
        input.payloadHash,
      ],
    })) as string[];
    const [code, entry, previous] = reply;
    return {
      code: code as PulseSubmitScriptCode,
      ...(entry ? { entry: parsePulseResponseEntry(entry) } : {}),
      ...(previous !== undefined
        ? { previous: previous ? parsePulseResponseEntry(previous) : null }
        : {}),
    };
  }

  async function readEntry(
    quizId: string,
    slideId: string,
    participantId: string,
  ): Promise<PulseResponseEntry | null> {
    const raw = await (
      await redis()
    ).hGet(pulseResponsesKey(quizId, slideId, keyPrefix), participantId);
    return raw ? parsePulseResponseEntry(raw) : null;
  }

  async function readAll(
    quizId: string,
    slideId: string,
  ): Promise<PulseResponseEntry[]> {
    const all = await (
      await redis()
    ).hGetAll(pulseResponsesKey(quizId, slideId, keyPrefix));
    return Object.values(all).map(parsePulseResponseEntry);
  }

  async function readClose(
    quizId: string,
    slideId: string,
  ): Promise<PulseCloseRecord | null> {
    const record = await (
      await redis()
    ).hGetAll(pulseResponsesCloseKey(quizId, slideId, keyPrefix));
    if (!record.status) return null;
    return {
      status: record.status as PulseCloseRecord["status"],
      reason: record.reason,
      closedAt: Number(record.closedAt),
      generation: Number(record.generation),
      ...(record.respondents !== undefined
        ? { respondents: Number(record.respondents) }
        : {}),
    };
  }

  async function close(input: {
    quizId: string;
    slideId: string;
    generation: number;
    reason: string;
    closedAt: number;
  }): Promise<"CLOSED" | "ALREADY" | "STALE"> {
    return (await (
      await redis()
    ).eval(CLOSE, {
      keys: [
        pulseLiveStateKey(input.quizId, keyPrefix),
        pulseResponsesCloseKey(input.quizId, input.slideId, keyPrefix),
      ],
      arguments: [
        input.slideId,
        String(input.generation),
        input.reason,
        String(input.closedAt),
      ],
    })) as "CLOSED" | "ALREADY" | "STALE";
  }

  async function claimHandoff(input: {
    quizId: string;
    slideId: string;
    token: string;
    now: number;
    leaseMs: number;
  }): Promise<"CLAIMED" | "BUSY" | "DONE" | "MISSING"> {
    return (await (
      await redis()
    ).eval(CLAIM, {
      keys: [pulseResponsesCloseKey(input.quizId, input.slideId, keyPrefix)],
      arguments: [input.token, String(input.now), String(input.leaseMs)],
    })) as "CLAIMED" | "BUSY" | "DONE" | "MISSING";
  }

  async function finishHandoff(input: {
    quizId: string;
    slideId: string;
    token: string;
    respondents: number;
    now: number;
  }): Promise<boolean> {
    return (
      (await (
        await redis()
      ).eval(FINISH, {
        keys: [pulseResponsesCloseKey(input.quizId, input.slideId, keyPrefix)],
        arguments: [input.token, String(input.respondents), String(input.now)],
      })) === 1
    );
  }

  async function releaseHandoff(input: {
    quizId: string;
    slideId: string;
    token: string;
  }): Promise<boolean> {
    return (
      (await (
        await redis()
      ).eval(RELEASE, {
        keys: [pulseResponsesCloseKey(input.quizId, input.slideId, keyPrefix)],
        arguments: [input.token],
      })) === 1
    );
  }

  /** Fixed-window limiter scoped to one participant in one quiz. */
  async function consumeRateLimit(input: {
    quizId: string;
    actorKey: string;
    limit: number;
    windowMs: number;
  }): Promise<boolean> {
    return (
      (await (
        await redis()
      ).eval(CONSUME, {
        keys: [rateLimitKey(input.quizId, input.actorKey, keyPrefix)],
        arguments: [String(input.limit), String(input.windowMs)],
      })) === 1
    );
  }

  return {
    loadState,
    submit,
    readEntry,
    readAll,
    readClose,
    close,
    claimHandoff,
    finishHandoff,
    releaseHandoff,
    consumeRateLimit,
  };
}
