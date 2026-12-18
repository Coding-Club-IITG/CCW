import { createHash } from "node:crypto";
import { isIP } from "node:net";

import { getRedis } from "@/lib/redis";

const windowSeconds = 60;
const prefix = "pulse:room-lookup";
const limits = {
  platform: 6000,
  ip: 1500,
  room: 1200,
  participant: 30,
} as const;

// The proxy must append the actual client IP (or replace the header entirely).
// Use the last hop, never an arbitrary client-supplied first hop.
function sourceIP(request: Request): string {
  const ip = request.headers.get("x-forwarded-for")?.split(",").at(-1)?.trim();
  return ip && isIP(ip) ? ip : "unknown";
}

function digest(value: string) {
  return createHash("sha256").update(value).digest("hex");
}

const consumeScript = `
for i, key in ipairs(KEYS) do
  if tonumber(redis.call("GET", key) or "0") >= tonumber(ARGV[i]) then
    return 0
  end
end
for _, key in ipairs(KEYS) do
  if redis.call("INCR", key) == 1 then
    redis.call("EXPIRE", key, ARGV[#ARGV])
  end
end
return 1
`;

async function consume(buckets: [string, number][]): Promise<boolean> {
  // Bound the request even if the shared Redis client is reconnecting.
  const signal = AbortSignal.timeout(2000);
  const redis = await new Promise<Awaited<ReturnType<typeof getRedis>>>(
    (resolve, reject) => {
      const abort = () => reject(new Error("Redis lookup limiter unavailable"));
      signal.addEventListener("abort", abort, { once: true });
      getRedis()
        .then(resolve, reject)
        .finally(() => signal.removeEventListener("abort", abort));
    },
  );
  const allowed = await redis.withAbortSignal(signal).eval(consumeScript, {
    keys: buckets.map(([name]) => `${prefix}:${name}`),
    arguments: [
      ...buckets.map(([, limit]) => String(limit)),
      String(windowSeconds),
    ],
  });
  return allowed === 1;
}

export function consumeRoomLookupLimit(request: Request, code: string | null) {
  const buckets: [string, number][] = [
    ["platform", limits.platform],
    [`ip:${digest(sourceIP(request))}`, limits.ip],
  ];
  if (code) buckets.push([`room:${digest(code)}`, limits.room]);
  return consume(buckets);
}

export function consumeParticipantLookupLimit(iitgUserId: string) {
  return consume([[`participant:${digest(iitgUserId)}`, limits.participant]]);
}
