import { createHash, randomBytes, randomUUID } from "node:crypto";
import { describe, expect, it } from "vitest";
import { generateRoomCode } from "@/lib/pulse/roomCode";
import { getRedis } from "@/lib/redis";

import {
  consumeParticipantLookupLimit,
  consumeRoomLookupLimit,
} from "@/lib/pulse/roomLookupRateLimit";

describe("Pulse lookup rate limits (Redis)", () => {
  it("atomically bounds concurrent requests per identity", async () => {
    const id = randomUUID();
    const attempts = await Promise.all(
      Array.from({ length: 40 }, () => consumeParticipantLookupLimit(id)),
    );
    expect(attempts.filter(Boolean)).toHaveLength(30);
    expect(await consumeParticipantLookupLimit(id)).toBe(false);
    expect(await consumeParticipantLookupLimit(randomUUID())).toBe(true);
    const redis = await getRedis();
    const key = `pulse:room-lookup:participant:${createHash("sha256").update(id).digest("hex")}`;
    expect(await redis.ttl(key)).toBeGreaterThan(0);
    expect(await redis.ttl(key)).toBeLessThanOrEqual(60);
    await redis.pExpire(key, 1);
    await expect.poll(() => redis.exists(key)).toBe(0);
    expect(await consumeParticipantLookupLimit(id)).toBe(true);
  });

  it("permits an entire 500-person classroom behind one IP to resolve one code", async () => {
    const code = generateRoomCode();
    const request = new Request("http://127.0.0.1/pulse", {
      headers: {
        "x-forwarded-for": `2001:db8:${randomBytes(2).toString("hex")}::1`,
      },
    });
    const results = await Promise.all(
      Array.from({ length: 500 }, () => consumeRoomLookupLimit(request, code)),
    );
    expect(results.every(Boolean)).toBe(true);
  });
});
