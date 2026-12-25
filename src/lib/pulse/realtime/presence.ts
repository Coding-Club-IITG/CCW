import type { PulseVerifiedActor } from "@/lib/pulse/realtime/protocol";
import type { PulseConnectionLifecycleHooks } from "@/lib/pulse/realtime/socketServer";
import { getRedis } from "@/lib/redis";
import { errorToLogMetadata, logger } from "@/lib/utils";

export const PULSE_PRESENCE_DEFAULTS = {
  keyPrefix: "pulse:presence",
  /** How long a connection counts as online after its last refresh. */
  ttlMs: 45_000,
  /** How often this process refreshes its live connections. */
  refreshMs: 15_000,
} as const;

type PresenceActor = Pick<PulseVerifiedActor, "kind" | "id">;
type Connection = { quizId: string; actor: PresenceActor };

/**
 * Tracks which users have at least one live connection to a quiz.
 *
 * Each user has one sorted set per quiz: member = socket ID, score = expiry.
 * Removing a socket ID can therefore never remove a newer connection, and
 * entries left by a crashed process expire on their own. This service only
 * records presence: it never changes quiz state or presenter ownership.
 */
export function createPulsePresence(
  options: {
    keyPrefix?: string;
    ttlMs?: number;
    refreshMs?: number;
    now?: () => number;
  } = {},
) {
  const { keyPrefix, ttlMs, refreshMs } = {
    ...PULSE_PRESENCE_DEFAULTS,
    ...options,
  };
  const now = options.now ?? Date.now;
  const connections = new Map<string, Connection>();
  const tails = new Map<string, Promise<void>>();

  const keyFor = (quizId: string, actor: PresenceActor) =>
    [keyPrefix, ...[quizId, actor.kind, actor.id].map(encodeURIComponent)].join(
      ":",
    );

  // Writes for one socket run in order, so a slow join or refresh cannot land
  // after that socket's disconnect.
  function enqueue(socketId: string, run: () => Promise<void>) {
    const tail = (tails.get(socketId) ?? Promise.resolve())
      .then(run)
      .catch((error) => {
        logger.error("Pulse presence update failed", {
          operation: "pulse.presence",
          ...errorToLogMetadata(error),
        });
      })
      .finally(() => {
        if (tails.get(socketId) === tail) tails.delete(socketId);
      });
    tails.set(socketId, tail);
    return tail;
  }

  function write(socketId: string, connection: Connection) {
    return enqueue(socketId, async () => {
      if (connections.get(socketId) !== connection) return;
      const key = keyFor(connection.quizId, connection.actor);
      const redis = await getRedis();
      await redis
        .multi()
        .zAdd(key, { value: socketId, score: now() + ttlMs })
        .zRemRangeByScore(key, "-inf", now())
        .pExpire(key, ttlMs)
        .exec();
    });
  }

  function erase(socketId: string, connection: Connection) {
    return enqueue(socketId, async () => {
      const redis = await getRedis();
      await redis.zRem(keyFor(connection.quizId, connection.actor), socketId);
    });
  }

  /** Records a connection, moving it if the socket switched quiz or identity. */
  async function add(socketId: string, quizId: string, actor: PresenceActor) {
    const previous = connections.get(socketId);
    const next = { quizId, actor: { kind: actor.kind, id: actor.id } };
    connections.set(socketId, next);
    if (
      previous &&
      keyFor(previous.quizId, previous.actor) !== keyFor(quizId, actor)
    ) {
      void erase(socketId, previous);
    }
    await write(socketId, next);
  }

  /** Removes only this socket. Pass `quizId` to ignore a leave for another quiz. */
  async function remove(socketId: string, quizId?: string) {
    const connection = connections.get(socketId);
    if (!connection || (quizId && connection.quizId !== quizId)) return;
    connections.delete(socketId);
    await erase(socketId, connection);
  }

  /** Extends every connection that is still open in this process. */
  async function refresh() {
    await Promise.all(
      [...connections].map(([socketId, connection]) =>
        write(socketId, connection),
      ),
    );
  }

  async function countConnections(quizId: string, actor: PresenceActor) {
    const redis = await getRedis();
    return redis.zCount(keyFor(quizId, actor), `(${now()}`, "+inf");
  }

  async function isOnline(quizId: string, actor: PresenceActor) {
    return (await countConnections(quizId, actor)) > 0;
  }

  const timer = setInterval(() => void refresh(), refreshMs);
  timer.unref();

  /** Pass to `attachPulseSocketServer({ hooks })`. */
  const hooks: PulseConnectionLifecycleHooks = {
    onJoin: ({ socketId, quizId, viewer }) =>
      add(socketId, quizId, viewer.actor),
    onLeave: ({ socketId, quizId }) => remove(socketId, quizId),
    onAccessRevoked: ({ socketId, quizId }) => remove(socketId, quizId),
    onDisconnect: ({ socketId }) => remove(socketId),
  };

  return {
    hooks,
    add,
    remove,
    refresh,
    isOnline,
    countConnections,
    /** Stops refreshing and removes this process's connections. */
    async close() {
      clearInterval(timer);
      await Promise.all([...connections.keys()].map((id) => remove(id)));
      await Promise.all(tails.values());
    },
  };
}
