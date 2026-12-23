import { createHash, randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { authRateLimitStorage } from "@/lib/auth/rateLimit";
import { disconnectRedis } from "@/lib/db/redis";

import { getTestRedis } from "../utils/redis";

describe("shared Better Auth rate limits", () => {
  let redis: Awaited<ReturnType<typeof getTestRedis>>;
  const key = randomUUID();
  const bucket = `ccw:auth:rate-limit:${createHash("sha256").update(key).digest("hex")}`;

  beforeAll(async () => {
    redis = await getTestRedis();
  });

  afterAll(async () => {
    if (redis?.isReady) await redis.del(bucket);
    disconnectRedis();
  });

  it("atomically enforces a rolling window and only renews it on success", async () => {
    const consume = () =>
      authRateLimitStorage.consume(key, { window: 10, max: 2 });
    expect(await consume()).toEqual({ allowed: true, retryAfter: null });
    await redis.pExpire(bucket, 4000);
    const decisions = await Promise.all(Array.from({ length: 4 }, consume));
    expect(decisions.filter((decision) => decision.allowed)).toHaveLength(1);
    expect(await redis.pTTL(bucket)).toBeGreaterThan(4000);

    await redis.pExpire(bucket, 2500);
    const denied = await consume();
    expect(denied.allowed).toBe(false);
    expect(denied.retryAfter).toBeGreaterThan(0);
    expect(denied.retryAfter).toBeLessThanOrEqual(3);
    expect(await redis.pTTL(bucket)).toBeLessThanOrEqual(2500);
    await redis.pExpire(bucket, 0);
    expect(await consume()).toEqual({ allowed: true, retryAfter: null });
  });
});
