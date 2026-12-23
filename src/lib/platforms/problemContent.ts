import { cp } from "@/lib/platforms/client";
import { renderProblemMath, decodeMathEntities } from "@/lib/math";
import type { Platform } from "@/lib/constants";
import { getIntegrationEnv } from "@/lib/env/integrations";

export { renderProblemMath, decodeMathEntities };

export type ProblemContentSnapshot = {
  title: string;
  statementHtml: string;
  inputSpecificationHtml: string;
  outputSpecificationHtml: string;
  constraintsHtml?: string;
  notesHtml?: string;
  samples: Array<{ input: string; output: string }>;
  timeLimitMs?: number;
  memoryLimitMb?: number;
  sourceUrl: string;
};

export type ProblemContentFetcher = (url: string) => Promise<string>;

type ProblemContentOptions = {
  fetcher?: ProblemContentFetcher;
};

const READER_URL = "https://r.jina.ai/";

type ProblemContentClient = {
  getProblemContent: (
    contestId: number | string,
    problemIndex: string,
    options?: ProblemContentOptions,
  ) => Promise<
    ProblemContentSnapshot & {
      platform: string;
      contestId: string;
      problemId: string;
    }
  >;
};

export async function fetchProblemContent(
  platform: Platform,
  contestId: string,
  problemIndex: string,
  options?: ProblemContentOptions,
): Promise<ProblemContentSnapshot> {
  const client = cp[platform] as unknown as Partial<ProblemContentClient>;
  if (!client.getProblemContent) {
    throw new Error("Installed CP-API does not support problem content");
  }

  const content =
    platform === "codeforces"
      ? await client.getProblemContent(Number(contestId), problemIndex, options)
      : await client.getProblemContent(contestId, problemIndex);

  return {
    title: content.title,
    statementHtml: content.statementHtml,
    inputSpecificationHtml: content.inputSpecificationHtml,
    outputSpecificationHtml: content.outputSpecificationHtml,
    constraintsHtml: content.constraintsHtml,
    notesHtml: content.notesHtml,
    samples: content.samples,
    timeLimitMs: content.timeLimitMs,
    memoryLimitMb: content.memoryLimitMb,
    sourceUrl: content.sourceUrl,
  };
}

/** Fetch a Codeforces problem page through Jina Reader */
export const fetchCodeforcesProblemHtml: ProblemContentFetcher = async (
  url,
) => {
  const target = new URL(url);
  if (target.hostname !== "codeforces.com") {
    throw new Error("Jina fallback only supports Codeforces URLs");
  }

  // Jina accepts the target URL as part of the Reader endpoint path
  target.protocol = "http:";
  const apiKey = getIntegrationEnv().JINA_API_KEY;
  const response = await fetch(`${READER_URL}${target.toString()}`, {
    headers: {
      "X-Return-Format": "html",
      ...(apiKey ? { Authorization: `Bearer ${apiKey}` } : {}),
    },
  });
  if (!response.ok) {
    throw new Error(`Jina Reader returned HTTP ${response.status}`);
  }
  return response.text();
};

/**
 * Fetch content while scheduling, retrying Codeforces verification challenges
 */
export async function fetchProblemContentForScheduling(
  platform: Platform,
  contestId: string,
  problemIndex: string,
): Promise<ProblemContentSnapshot> {
  try {
    return await fetchProblemContent(platform, contestId, problemIndex);
  } catch (error) {
    if (
      platform !== "codeforces" ||
      !(error instanceof Error) ||
      error.name !== "ProblemContentAccessError"
    ) {
      throw error;
    }

    return fetchProblemContent(platform, contestId, problemIndex, {
      fetcher: fetchCodeforcesProblemHtml,
    });
  }
}
