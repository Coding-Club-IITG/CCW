import { createHash } from "node:crypto";
import type { BetterAuthOptions } from "better-auth";

import { getRedis } from "@/lib/db/redis";

// Match Better Auth's memory policy. Only accepted requests renew the window.
const consume = `
local count = tonumber(redis.call('GET', KEYS[1]) or '0')
if count >= tonumber(ARGV[1]) then
  return math.max(1, math.ceil(redis.call('PTTL', KEYS[1]) / 1000))
end
redis.call('SET', KEYS[1], count + 1, 'PX', ARGV[2])
return 0
`;

export const authRateLimitStorage = {
  async consume(key, rule) {
    const redis = await getRedis();
    // Better Auth's key includes the client IP and request path
    const digest = createHash("sha256").update(key).digest("hex");
    const retryAfter = await redis.eval(consume, {
      keys: [`ccw:auth:rate-limit:${digest}`],
      arguments: [String(rule.max), String(rule.window * 1000)],
    });
    if (
      typeof retryAfter !== "number" ||
      !Number.isSafeInteger(retryAfter) ||
      retryAfter < 0
    )
      throw new Error("Invalid authentication rate limit response");
    return retryAfter === 0
      ? { allowed: true, retryAfter: null }
      : { allowed: false, retryAfter };
  },
} satisfies NonNullable<BetterAuthOptions["rateLimit"]>["customStorage"];
