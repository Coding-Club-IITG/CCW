import { createHash } from "node:crypto";

import type {
  PulseRealtimeError,
  PulseVerifiedActor,
} from "@/lib/pulse/realtime/protocol";
import { getRedis } from "@/lib/redis";

export const PULSE_IDEMPOTENCY_DEFAULTS = {
  keyPrefix: "pulse:cmd",
  /** How long completed/failed/uncertain records are kept for safe retries (1 hour). */
  retentionSeconds: 3600,
  /** How long a pending reservation is considered actively running before becoming expired (30 s). */
  pendingLeaseMs: 30_000,
  /** How long a concurrent duplicate waits for the first attempt before returning PULSE_COMMAND_IN_PROGRESS. */
  waitTimeoutMs: 5_000,
  /** Polling interval while waiting on an in-flight duplicate. */
  pollIntervalMs: 50,
  /** Bound on each Redis call so hung connections fail closed quickly. */
  redisTimeoutMs: 2_000,
} as const;

export type PulseCommandScope = {
  quizId: string;
  actor: Pick<PulseVerifiedActor, "kind" | "id">;
  command: string;
  idempotencyKey: string;
};

export type PulseStoredOutcome = {
  version?: number;
  serverTime: string;
  result?: Record<string, unknown>;
};

export type PulseIdempotencyRecord =
  | {
      status: "pending";
      payloadHash: string;
      ownerToken: string;
      startedAt: number;
      leaseExpiresAt: number;
    }
  | {
      status: "completed";
      payloadHash: string;
      outcome: PulseStoredOutcome;
      completedAt: number;
    }
  | {
      status: "failed";
      payloadHash: string;
      error: PulseRealtimeError;
      completedAt: number;
    }
  | {
      status: "uncertain";
      payloadHash: string;
      updatedAt: number;
    };

export type ReserveOrGetResult =
  | { state: "reserved" }
  | { state: "conflict" }
  | {
      state: "pending";
      record: Extract<PulseIdempotencyRecord, { status: "pending" }>;
    }
  | {
      state: "pending_expired";
      record: Extract<PulseIdempotencyRecord, { status: "pending" }>;
    }
  | {
      state: "completed";
      record: Extract<PulseIdempotencyRecord, { status: "completed" }>;
    }
  | {
      state: "failed";
      record: Extract<PulseIdempotencyRecord, { status: "failed" }>;
    }
  | {
      state: "uncertain";
      record: Extract<PulseIdempotencyRecord, { status: "uncertain" }>;
    };

export interface PulseIdempotencyStore {
  reserveOrGet(input: {
    key: string;
    payloadHash: string;
    ownerToken: string;
    nowMs: number;
    leaseExpiresAt: number;
    retentionSeconds: number;
  }): Promise<ReserveOrGetResult>;
  get(key: string): Promise<PulseIdempotencyRecord | null>;
  complete(input: {
    key: string;
    ownerToken: string;
    payloadHash: string;
    outcome: PulseStoredOutcome;
    completedAt: number;
    retentionSeconds: number;
    allowReconcile?: boolean;
  }): Promise<boolean>;
  fail(input: {
    key: string;
    ownerToken: string;
    payloadHash: string;
    error: PulseRealtimeError;
    completedAt: number;
    retentionSeconds: number;
  }): Promise<boolean>;
  markUncertain(input: {
    key: string;
    ownerToken: string;
    payloadHash: string;
    updatedAt: number;
    retentionSeconds: number;
  }): Promise<boolean>;
  release(input: { key: string; ownerToken: string }): Promise<boolean>;
}

function digest(value: string): string {
  return createHash("sha256").update(value).digest("hex");
}

/**
 * Builds a collision-resistant Redis key scoped strictly to:
 * quiz, verified actor (kind + id), operation (command), and idempotencyKey.
 */
export function buildIdempotencyKey(
  scope: PulseCommandScope,
  prefix: string = PULSE_IDEMPOTENCY_DEFAULTS.keyPrefix,
): string {
  const actorKey = `${scope.actor.kind}:${scope.actor.id}`;
  return [
    prefix,
    digest(scope.quizId),
    digest(actorKey),
    digest(scope.command),
    digest(scope.idempotencyKey),
  ].join(":");
}

const RESERVE_OR_GET_SCRIPT = `
local key = KEYS[1]
local payloadHash = ARGV[1]
local ownerToken = ARGV[2]
local nowMs = tonumber(ARGV[3])
local leaseExpiresAt = tonumber(ARGV[4])
local ttl = tonumber(ARGV[5])

local raw = redis.call("GET", key)
if not raw then
  local rec = cjson.encode({
    status = "pending",
    payloadHash = payloadHash,
    ownerToken = ownerToken,
    startedAt = nowMs,
    leaseExpiresAt = leaseExpiresAt
  })
  redis.call("SET", key, rec, "EX", ttl)
  return { "reserved", "" }
end

local ok, rec = pcall(cjson.decode, raw)
if not ok or type(rec) ~= "table" then
  return { "uncertain", "" }
end

if rec.payloadHash ~= payloadHash then
  return { "conflict", "" }
end

if rec.status == "completed" then
  return { "completed", raw }
end
if rec.status == "failed" then
  return { "failed", raw }
end
if rec.status == "uncertain" then
  return { "uncertain", raw }
end
if rec.status == "pending" then
  if nowMs >= tonumber(rec.leaseExpiresAt or 0) then
    return { "pending_expired", raw }
  end
  return { "pending", raw }
end
return { "uncertain", raw }
`;

const SETTLE_SCRIPT = `
local key = KEYS[1]
local ownerToken = ARGV[1]
local payloadHash = ARGV[2]
local nextRaw = ARGV[3]
local ttl = tonumber(ARGV[4])
local allowReconcile = ARGV[5]

local raw = redis.call("GET", key)
if not raw then
  return 0
end

local ok, rec = pcall(cjson.decode, raw)
if not ok or type(rec) ~= "table" then
  return 0
end

if rec.payloadHash ~= payloadHash then
  return 0
end

if rec.status == "pending" and rec.ownerToken == ownerToken then
  redis.call("SET", key, nextRaw, "EX", ttl)
  return 1
end

if allowReconcile == "1" and (rec.status == "pending" or rec.status == "uncertain") then
  redis.call("SET", key, nextRaw, "EX", ttl)
  return 1
end

return 0
`;

const RELEASE_SCRIPT = `
local key = KEYS[1]
local ownerToken = ARGV[1]

local raw = redis.call("GET", key)
if not raw then
  return 0
end

local ok, rec = pcall(cjson.decode, raw)
if not ok or type(rec) ~= "table" then
  return 0
end

if rec.status == "pending" and rec.ownerToken == ownerToken then
  redis.call("DEL", key)
  return 1
end

return 0
`;

function parseRecord(raw: string): PulseIdempotencyRecord | null {
  if (!raw) return null;
  try {
    const parsed = JSON.parse(raw) as PulseIdempotencyRecord;
    return parsed && typeof parsed === "object" && "status" in parsed
      ? parsed
      : null;
  } catch {
    return null;
  }
}

export async function getRedisWithTimeout(timeoutMs: number) {
  const signal = AbortSignal.timeout(timeoutMs);
  const client = await new Promise<Awaited<ReturnType<typeof getRedis>>>(
    (resolve, reject) => {
      const abort = () =>
        reject(new Error("Redis idempotency store unavailable"));
      signal.addEventListener("abort", abort, { once: true });
      getRedis()
        .then(resolve, reject)
        .finally(() => signal.removeEventListener("abort", abort));
    },
  );
  return { client, signal };
}

export function createRedisIdempotencyStore(
  options: {
    timeoutMs?: number;
    /** Already connected and owned by the caller, e.g. a scripted test server. */
    client?: Awaited<ReturnType<typeof getRedis>>;
  } = {},
): PulseIdempotencyStore {
  const timeoutMs =
    options.timeoutMs ?? PULSE_IDEMPOTENCY_DEFAULTS.redisTimeoutMs;

  const connection = () =>
    options.client
      ? { client: options.client, signal: AbortSignal.timeout(timeoutMs) }
      : getRedisWithTimeout(timeoutMs);

  async function settle(
    key: string,
    ownerToken: string,
    payloadHash: string,
    record: PulseIdempotencyRecord,
    retentionSeconds: number,
    allowReconcile = false,
  ): Promise<boolean> {
    const { client, signal } = await connection();
    const result = await client.withAbortSignal(signal).eval(SETTLE_SCRIPT, {
      keys: [key],
      arguments: [
        ownerToken,
        payloadHash,
        JSON.stringify(record),
        String(retentionSeconds),
        allowReconcile ? "1" : "0",
      ],
    });
    return result === 1;
  }

  return {
    async reserveOrGet({
      key,
      payloadHash,
      ownerToken,
      nowMs,
      leaseExpiresAt,
      retentionSeconds,
    }) {
      const { client, signal } = await connection();
      const raw = (await client
        .withAbortSignal(signal)
        .eval(RESERVE_OR_GET_SCRIPT, {
          keys: [key],
          arguments: [
            payloadHash,
            ownerToken,
            String(nowMs),
            String(leaseExpiresAt),
            String(retentionSeconds),
          ],
        })) as [string, string];
      const [state, json] = raw;
      if (state === "reserved") return { state: "reserved" };
      if (state === "conflict") return { state: "conflict" };
      const record = parseRecord(json);
      if (!record) {
        return {
          state: "uncertain",
          record: { status: "uncertain", payloadHash, updatedAt: nowMs },
        };
      }
      if (state === "completed" && record.status === "completed") {
        return { state: "completed", record };
      }
      if (state === "failed" && record.status === "failed") {
        return { state: "failed", record };
      }
      if (state === "pending" && record.status === "pending") {
        return { state: "pending", record };
      }
      if (state === "pending_expired" && record.status === "pending") {
        return { state: "pending_expired", record };
      }
      return {
        state: "uncertain",
        record: { status: "uncertain", payloadHash, updatedAt: nowMs },
      };
    },

    async get(key) {
      const { client, signal } = await connection();
      const raw = await client.withAbortSignal(signal).get(key);
      return raw ? parseRecord(raw) : null;
    },

    complete({
      key,
      ownerToken,
      payloadHash,
      outcome,
      completedAt,
      retentionSeconds,
      allowReconcile,
    }) {
      return settle(
        key,
        ownerToken,
        payloadHash,
        { status: "completed", payloadHash, outcome, completedAt },
        retentionSeconds,
        allowReconcile,
      );
    },

    fail({
      key,
      ownerToken,
      payloadHash,
      error,
      completedAt,
      retentionSeconds,
    }) {
      return settle(
        key,
        ownerToken,
        payloadHash,
        { status: "failed", payloadHash, error, completedAt },
        retentionSeconds,
      );
    },

    markUncertain({
      key,
      ownerToken,
      payloadHash,
      updatedAt,
      retentionSeconds,
    }) {
      return settle(
        key,
        ownerToken,
        payloadHash,
        { status: "uncertain", payloadHash, updatedAt },
        retentionSeconds,
      );
    },

    async release({ key, ownerToken }) {
      const { client, signal } = await connection();
      const result = await client.withAbortSignal(signal).eval(RELEASE_SCRIPT, {
        keys: [key],
        arguments: [ownerToken],
      });
      return result === 1;
    },
  };
}
