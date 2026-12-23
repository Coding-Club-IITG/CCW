import { cp, type TryAcquire } from "@coding-club-iitg/cp-api";

import { getRedis } from "@/lib/db/redis";

// The key's remaining TTL is the time until the bucket is full
// Each accepted request adds one refill interval
const consumeToken = `
local interval, burst = tonumber(ARGV[1]), tonumber(ARGV[2])
local ttl = math.max(0, redis.call('PTTL', KEYS[1]))
local retry = ttl + interval - burst * interval
if retry > 0 then return math.ceil(retry) end
redis.call('SET', KEYS[1], '1', 'PX', ttl + interval)
return 0
`;

export class PlatformQuotaUnavailable extends Error {
  constructor(cause: unknown) {
    super("Platform quota could not be checked", { cause });
  }
}

const tryAcquire: TryAcquire = async (rule) => {
  const { platform, requestsPerSecond, burst, strategy } = rule;
  if (strategy !== "token-bucket")
    throw new Error("Unsupported quota strategy");
  try {
    const redis = await getRedis();
    const delay = await redis.eval(consumeToken, {
      keys: [`ccw:platform:${platform}:request-slot`],
      arguments: [String(Math.ceil(1000 / requestsPerSecond)), String(burst)],
    });
    if (typeof delay !== "number" || !Number.isSafeInteger(delay) || delay < 0)
      throw new Error("Invalid platform quota response");
    return delay === 0
      ? { allowed: true }
      : { allowed: false, retryAfterMs: delay };
  } catch (error) {
    throw new PlatformQuotaUnavailable(error);
  }
};

cp.configure({ rateLimit: { strategy: "token-bucket", tryAcquire } });

export { cp };
export { RateLimitError } from "@coding-club-iitg/cp-api";
