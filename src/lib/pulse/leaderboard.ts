import { PULSE_DECK_LIMITS } from "./constants";
import { liveRedis, type createPulseLiveState } from "./realtime/liveState";
import { pulseIdSchema } from "./realtime/protocol";

export function createPulseLeaderboard(
  live: ReturnType<typeof createPulseLiveState>,
) {
  return {
    async top(
      quizId: string,
      limit: number = PULSE_DECK_LIMITS.maxParticipants,
    ) {
      if (
        !Number.isInteger(limit) ||
        limit < 1 ||
        limit > PULSE_DECK_LIMITS.maxParticipants
      )
        throw new RangeError("Invalid leaderboard limit");
      const redis = await liveRedis();
      const rows = await redis.zRangeWithScores(
        live.leaderboardKey(quizId),
        0,
        limit - 1,
        { REV: true },
      );
      let rank = 0;
      return rows.map(({ value, score }, index) => {
        if (score !== rows[index - 1]?.score) rank = index + 1;
        return { participantId: value, rank, score: score / 100 };
      });
    },
    async standing(quizId: string, participantId: string) {
      const redis = await liveRedis();
      const row = (await redis.eval(
        `
        local score = redis.call('ZSCORE', KEYS[1], ARGV[1])
        if not score then return false end
        return {score, 1 + redis.call('ZCOUNT', KEYS[1], '(' .. score, '+inf')}
      `,
        {
          keys: [live.leaderboardKey(quizId)],
          arguments: [pulseIdSchema.parse(participantId)],
        },
      )) as [string, number] | null;
      return row ? { score: Number(row[0]) / 100, rank: row[1] } : null;
    },
  };
}
