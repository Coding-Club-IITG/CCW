import type { RateLimitRule } from "@coding-club-iitg/cp-api";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";

import { disconnectRedis } from "@/lib/db/redis";
import { cp } from "@/lib/platforms/client";

import { getTestRedis } from "../utils/redis";

const { rateLimit } = cp.getConfig();
const tryAcquire = rateLimit.tryAcquire!;
const cfKey = "ccw:platform:codeforces:request-slot";
const acKey = "ccw:platform:atcoder:request-slot";

function rule(platform: RateLimitRule["platform"]): RateLimitRule {
  const limit = rateLimit.platforms![platform]!;
  return {
    platform,
    strategy: rateLimit.strategy!,
    requestsPerSecond: limit.requestsPerSecond!,
    burst: limit.burst!,
  };
}

describe("CP API shared platform quotas", () => {
  let redis: Awaited<ReturnType<typeof getTestRedis>>;
  beforeAll(async () => {
    redis = await getTestRedis();
  });

  beforeEach(async () => {
    await redis.del([cfKey, acKey]);
  });

  afterAll(async () => {
    if (redis?.isReady) await redis.del([cfKey, acKey]);
    disconnectRedis();
  });

  it("grants one concurrent Codeforces attempt and keeps AtCoder independent", async () => {
    const decisions = await Promise.all(
      Array.from({ length: 5 }, () => tryAcquire(rule("codeforces"))),
    );
    expect(decisions.filter((result) => result.allowed)).toHaveLength(1);
    for (const decision of decisions) {
      if (decision.allowed) continue;
      expect(decision.retryAfterMs).toBeGreaterThan(0);
      expect(decision.retryAfterMs).toBeLessThanOrEqual(2000);
    }
    expect(await redis.pTTL(cfKey)).toBeGreaterThan(0);
    expect(await tryAcquire(rule("atcoder"))).toEqual({ allowed: true });
  });

  it("allows the configured burst, refills one token and never extends a denial", async () => {
    const atcoder = rule("atcoder");
    const attempts = await Promise.all(
      Array.from({ length: 5 }, () => tryAcquire(atcoder)),
    );
    expect(attempts.filter((decision) => decision.allowed)).toHaveLength(3);
    // Simulate a partial refill without sleeping or changing the Redis clock.
    await redis.pExpire(acKey, 3500);
    expect(await tryAcquire(atcoder)).toEqual({ allowed: true });
    const denied = await tryAcquire(atcoder);
    expect(denied.allowed).toBe(false);
    if (!denied.allowed) {
      expect(denied.retryAfterMs).toBeGreaterThan(0);
      expect(denied.retryAfterMs).toBeLessThanOrEqual(1500);
    }
    expect(await redis.pTTL(acKey)).toBeLessThanOrEqual(5500);
  });
});
