import { getRedis } from "@/lib/db/redis";

export async function getTestRedis() {
  const url = new URL(process.env.REDIS_URL!);
  if (
    !["localhost", "127.0.0.1", "[::1]"].includes(url.hostname) ||
    url.pathname !== "/15"
  ) {
    throw new Error("Integration tests require local Redis database 15");
  }
  return getRedis();
}
