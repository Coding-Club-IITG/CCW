import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  healthCheck: vi.fn(),
  atcoder: {
    getContestProblems: vi.fn(),
    getProblemDifficulties: vi.fn(),
    getProblem: vi.fn(),
    getUserSubmissions: vi.fn(),
    getUser: vi.fn(),
    getRankFromRating: vi.fn(),
    getUserAffiliation: vi.fn(),
  },
  codeforces: {
    getSubmissionsSince: vi.fn(),
  },
}));

vi.mock("@/lib/platforms/client", () => ({
  cp: {
    atcoder: mocks.atcoder,
    codeforces: mocks.codeforces,
    health: { check: mocks.healthCheck },
  },
}));

vi.mock("@/lib/cache/redis", () => ({
  cachedFetch: vi.fn(
    async (_key: string, _ttl: number, fetcher: () => Promise<unknown>) =>
      fetcher(),
  ),
}));

vi.mock("@/lib/telemetry/logger", () => ({
  logger: { warn: vi.fn() },
  errorToLogMetadata: vi.fn(() => ({})),
}));

import {
  getProblemById,
  getUserInfo,
  getUserSubmissions,
  isAtCoderAPIReachable,
} from "@/lib/platforms/atcoder";
import {
  isCodeforcesAPIReachable,
  getUserSubmissionsSince,
} from "@/lib/platforms/codeforces";

beforeEach(() => {
  vi.clearAllMocks();
});

describe("platform adapters", () => {
  it("maps the SDK AtCoder problem shape to CCW's existing contract", async () => {
    const problem = {
      id: "abc100_a",
      contest_id: "abc100",
      problem_index: "A",
      name: "Happy Birthday!",
      title: "A - Happy Birthday!",
      difficulty: 42,
    };
    mocks.atcoder.getProblem.mockResolvedValue(problem);

    await expect(getProblemById("abc100_a")).resolves.toEqual({
      problem: {
        id: "abc100_a",
        contest_id: "abc100",
        problem_index: "A",
        name: "Happy Birthday!",
        title: "A - Happy Birthday!",
      },
      difficulty: 42,
    });
  });

  it("delegates AtCoder submission filtering to CP-API", async () => {
    mocks.atcoder.getUserSubmissions.mockResolvedValue([]);
    await getUserSubmissions("tourist", 123);
    expect(mocks.atcoder.getUserSubmissions).toHaveBeenCalledWith("tourist", {
      fromSecond: 123,
    });
  });

  it("preserves null-returning AtCoder user lookup failures", async () => {
    mocks.atcoder.getUser.mockRejectedValue(new Error("offline"));
    await expect(getUserInfo("tourist")).resolves.toBeNull();
  });

  it("uses the unified AtCoder health check", async () => {
    mocks.healthCheck.mockResolvedValue([{ reachable: true }]);
    await expect(isAtCoderAPIReachable()).resolves.toBe(true);
    expect(mocks.healthCheck).toHaveBeenCalledWith("ATCODER");
  });

  it.each(["rate-limited", "limiter-error"])(
    "leaves reachability unknown when a probe is skipped (%s)",
    async (skipped) => {
      mocks.healthCheck.mockResolvedValue([{ reachable: false, skipped }]);
      await expect(isAtCoderAPIReachable()).resolves.toBeNull();
      await expect(isCodeforcesAPIReachable()).resolves.toBeNull();
    },
  );

  it("delegates Codeforces pagination and timing to CP-API", async () => {
    mocks.codeforces.getSubmissionsSince.mockResolvedValue([]);
    await getUserSubmissionsSince("tourist", 456);
    expect(mocks.codeforces.getSubmissionsSince).toHaveBeenCalledWith(
      "tourist",
      456,
    );
  });
});
