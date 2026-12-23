/**
 * AtCoder utilities
 * Wrapping @coding-club-iitg/cp-api
 */

import type {
  ACProblem as SDKACProblem,
  ACProblemModel,
  ACSubmission,
  ACUserInfo,
} from "@coding-club-iitg/cp-api";

import { cachedFetch } from "@/lib/cache/redis";
import { cp } from "@/lib/platforms/client";
import { errorToLogMetadata, logger } from "@/lib/telemetry/logger";

const ATCODER_METADATA_TTL_SECONDS = 86_400;

export type ACProblem = Omit<SDKACProblem, "difficulty">;
export type { ACSubmission, ACUserInfo };
export type ACProblemDifficulty = ACProblemModel;

export async function getContestProblems(
  contestId: string,
): Promise<ACProblem[]> {
  return cachedFetch(
    `ccw:ac:contest_problems:${contestId}`,
    ATCODER_METADATA_TTL_SECONDS,
    async () =>
      (await cp.atcoder.getContestProblems(contestId)).map(
        ({ difficulty: _difficulty, ...problem }) => problem,
      ),
  );
}

export async function getProblemDifficulties(): Promise<
  Record<string, ACProblemDifficulty>
> {
  return cachedFetch(
    "ccw:ac:problem_difficulties:v1",
    ATCODER_METADATA_TTL_SECONDS,
    () => cp.atcoder.getProblemDifficulties(),
  );
}

export async function getProblemById(
  problemId: string,
): Promise<{ problem: ACProblem; difficulty: number } | null> {
  return cachedFetch(
    `ccw:ac:problem:${problemId}:v1`,
    ATCODER_METADATA_TTL_SECONDS,
    async () => {
      const problem = await cp.atcoder.getProblem(problemId);
      if (!problem) return null;
      const { difficulty, ...metadata } = problem;
      return { problem: metadata, difficulty: difficulty ?? 0 };
    },
  );
}

export async function getUserSubmissions(
  handle: string,
  fromSecond: number,
): Promise<ACSubmission[]> {
  return cp.atcoder.getUserSubmissions(handle, { fromSecond });
}

export async function getUserInfo(handle: string): Promise<ACUserInfo | null> {
  try {
    return await cp.atcoder.getUser(handle);
  } catch (err) {
    logger.warn("AtCoder user lookup failed", {
      operation: "get_user_info",
      ...errorToLogMetadata(err),
    });
    return null;
  }
}

export function getACRankFromRating(rating: number): string {
  return cp.atcoder.getRankFromRating(rating);
}

export async function getUserAffiliation(
  handle: string,
): Promise<string | null> {
  return cp.atcoder.getUserAffiliation(handle);
}

export async function isAtCoderAPIReachable(): Promise<boolean | null> {
  const [health] = await cp.health.check("ATCODER");
  return health?.skipped ? null : (health?.reachable ?? false);
}
