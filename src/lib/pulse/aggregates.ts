import { checkSelection, scoreResponse, type McqContent } from "./scoring";
import { pulseIdSchema } from "./realtime/protocol";
import type { createPulseLiveState } from "./realtime/liveState";
import type { PulseSlide, PulseSettings } from "./deckSchemas";
import { PULSE_DECK_LIMITS } from "./constants";

export type PulseResponseChange = {
  quizId: string;
  slideId: string;
  participantId: string;
  previous: { revision: number; selectedOptions: number[] } | null;
  next: { revision: number; selectedOptions: number[] };
};

export type PulseChart = {
  slideId: string;
  participantCount: number;
  optionCounts: Record<string, number>;
  correctCount?: number;
  incorrectCount?: number;
};

export function emptyChart(slideId: string, content: McqContent): PulseChart {
  return {
    slideId,
    participantCount: 0,
    optionCounts: Object.fromEntries(content.options.map((_, i) => [i, 0])),
    ...(content.poll ? {} : { correctCount: 0, incorrectCount: 0 }),
  };
}

export function contribution(
  content: McqContent,
  participantId: string,
  response: PulseResponseChange["next"],
) {
  const { revision, selectedOptions } = response;
  if (
    !Number.isSafeInteger(revision) ||
    revision < 1 ||
    revision > 99_999_999_999_999 ||
    !selectedOptions?.length
  )
    throw new RangeError("Invalid accepted response");
  return {
    participantId: pulseIdSchema.parse(participantId),
    revision,
    selectedOptions: [...selectedOptions].sort((a, b) => a - b),
    correct: checkSelection(content, selectedOptions),
  };
}

export type Contribution = ReturnType<typeof contribution> & {
  score?: ReturnType<typeof scoreResponse>;
};

export type FinalResponse = PulseResponseChange["next"] & {
  quizId: string;
  slideId: string;
  participantId: string;
  questionDurationMs: number | null;
  remainingActiveMs: number | null;
};

export function createPulseScoring(
  live: ReturnType<typeof createPulseLiveState>,
  loadDeck: (quizId: string) => {
    slides: readonly PulseSlide[];
    settings: PulseSettings;
  },
) {
  function question(quizId: string, slideId: string) {
    const deck = loadDeck(quizId);
    const slide = deck.slides.find((s) => s.slideId === slideId);
    if (slide?.type !== "mcq") throw new Error("Missing Pulse question");
    return {
      content: slide.content,
      scoring: deck.settings.scoring,
      reveal: deck.settings.reveal,
    };
  }
  return {
    async scoreFinalResponses(input: {
      handoffId: string;
      quizId: string;
      slideId: string;
      responses: readonly FinalResponse[];
    }): Promise<void> {
      const { quizId, slideId, responses } = input;
      const { content, scoring, reveal } = question(quizId, slideId);
      if (responses.length > PULSE_DECK_LIMITS.maxParticipants)
        throw new RangeError("Too many Pulse responses");
      const entries = responses.map((response) => {
        if (response.quizId !== quizId || response.slideId !== slideId)
          throw new Error("Mismatched Pulse response scope");
        return {
          ...contribution(content, response.participantId, response),
          ...(content.poll
            ? {}
            : { score: scoreResponse(scoring, content, response) }),
        };
      });
      const written = await live.commitResults(
        quizId,
        emptyChart(slideId, content),
        entries,
        {
          showParticipantScore: reveal.showParticipantScore,
          floorCents:
            scoring.scoreFloor === undefined ? null : scoring.scoreFloor * 100,
        },
      );
      if (written === false && !(await live.finalized(quizId, slideId)))
        throw new Error("Pulse scoring not finalized");
    },
    async onResponseChanged({
      quizId,
      slideId,
      participantId,
      next,
    }: PulseResponseChange) {
      const { content } = question(quizId, slideId);
      await live.commitResults(quizId, emptyChart(slideId, content), [
        contribution(content, participantId, next),
      ]);
    },
    async readChart(quizId: string, slideId: string) {
      const { content } = question(quizId, slideId);
      return (
        (await live.readChart(quizId, slideId)) ?? emptyChart(slideId, content)
      );
    },
  };
}

// The chart and each participant's latest contribution share one slide hash.
// Only the stored selection can be subtracted when callbacks arrive out of order.
export const APPLY_RESULTS = `
local version = redis.call('HGET', KEYS[1], 'version')
if not version then return redis.error_reply('Missing Pulse live state') end
local source = cjson.decode(redis.call('HGET', KEYS[1], 'source'))
local chart = cjson.decode(redis.call('HGET', KEYS[2], 'chart') or ARGV[1])
local changes = cjson.decode(ARGV[2])
local final = ARGV[3] == '1'
local floor = tonumber(ARGV[4])
local closed = redis.call('HGET', KEYS[2], 'finalized')
local invalidate = closed and source.presenterResults and source.presenterResults ~= cjson.null
local showScores = final and ARGV[5] == '1'
if closed and not final then return false end
if ARGV[4] ~= '' and not floor then error('Invalid score floor') end
if source.activeSlideId ~= chart.slideId or
   (source.status ~= 'live' and source.status ~= 'paused' and source.status ~= 'interaction_locked') then
  if final and closed then
    for _, encodedEntry in ipairs(changes) do
      local entry = cjson.decode(encodedEntry)
      local old = redis.call('HGET', KEYS[2], 'p:' .. entry.participantId)
      if not old or cjson.decode(old).revision < entry.revision then error('Inactive Pulse question') end
    end
    return false
  end
  if final then error('Inactive Pulse question') end
  return false
end
local writes = {}
local rankings = {}
local totals = {}
local seen = {}
local function count(entry, delta)
  chart.participantCount = chart.participantCount + delta
  for _, index in ipairs(entry.selectedOptions) do
    local key = tostring(index)
    local next = chart.optionCounts[key] + delta
    if next < 0 then error('Invalid Pulse option count') end
    chart.optionCounts[key] = next
  end
  if chart.correctCount then
    local field = entry.correct and 'correctCount' or 'incorrectCount'
    chart[field] = chart[field] + delta
    if chart[field] < 0 then error('Invalid Pulse correctness count') end
  end
end
for _, encodedEntry in ipairs(changes) do
  local entry = cjson.decode(encodedEntry)
  local field = 'p:' .. entry.participantId
  if seen[field] then error('Duplicate participant in Pulse batch') end
  seen[field] = true
  local raw = redis.call('HGET', KEYS[2], field)
  local old = raw and cjson.decode(raw)
  local newer = not old or old.revision < entry.revision
  if final and not closed and old and old.revision > entry.revision then
    error('Stale Pulse final response')
  end
  if final and old and old.revision == entry.revision and not old.score then
    if #old.selectedOptions ~= #entry.selectedOptions then error('Conflicting Pulse response') end
    for i, option in ipairs(old.selectedOptions) do
      if option ~= entry.selectedOptions[i] then error('Conflicting Pulse response') end
    end
  end
  if closed and not old then error('New response on a finalized Pulse question') end
  if newer then
    if old then count(old, -1) end
    count(entry, 1)
  end
  if newer or (entry.score and old.revision == entry.revision and not old.score) then
    if entry.score then
      local id = entry.participantId
      local previous = old and old.score and old.score.scoreCents or 0
      local ranked = redis.call('ZSCORE', KEYS[3], id)
      local rawTotal = ranked
      if floor then rawTotal = redis.call('HGET', KEYS[4], id) end
      if (ranked and not rawTotal) or (rawTotal and not ranked) or (old and old.score and not rawTotal) then
        error('Missing Pulse total')
      end
      local delta = entry.score.scoreCents - previous
      local total = tonumber(rawTotal or '0') + delta
      if math.abs(delta) > 9007199254740991 or math.abs(total) > 9007199254740991 or total ~= math.floor(total) then
        error('Unsafe Pulse total')
      end
      if floor then
        totals[#totals + 1] = id
        totals[#totals + 1] = string.format('%.0f', total)
      end
      rankings[#rankings + 1] = string.format('%.0f', floor and math.max(floor, total) or total)
      rankings[#rankings + 1] = id
    end
    writes[#writes + 1] = field
    writes[#writes + 1] = encodedEntry
  end
end
if final and not closed then
  if chart.participantCount ~= #changes then error('Incomplete Pulse final responses') end
  writes[#writes + 1] = 'finalized'
  writes[#writes + 1] = '1'
end
if #writes == 0 then return false end
if chart.participantCount < 0 or chart.participantCount > ${PULSE_DECK_LIMITS.maxParticipants} then
  return redis.error_reply('Invalid Pulse respondent count')
end
local encoded = cjson.encode(chart)
local privateScores = {}
if showScores and #rankings > 0 then
  local actors = {}
  for _, participant in ipairs(source.participants or {}) do
    if not participant.blocked and not participant.removed then
      actors[participant.participantId] = participant.actorId
    end
  end
  for i = 1, #rankings, 2 do
    local actorId = actors[rankings[i + 1]]
    if actorId then privateScores[actorId] = rankings[i] end
  end
end
local encodedScores = cjson.encode(privateScores)
local nextVersion = tonumber(version) + 1
if nextVersion > 9007199254740991 then return redis.error_reply('Invalid Pulse version') end
if #rankings > 0 then
  local kind = redis.call('TYPE', KEYS[3]).ok
  if kind ~= 'none' and kind ~= 'zset' then error('Invalid Pulse leaderboard') end
end
redis.call('HSET', KEYS[2], 'chart', encoded, unpack(writes))
if #totals > 0 then redis.call('HSET', KEYS[4], unpack(totals)) end
if #rankings > 0 then redis.call('ZADD', KEYS[3], unpack(rankings)) end
redis.call('HSET', KEYS[1], 'version', string.format('%.0f', nextVersion), 'chart', encoded)
if final then redis.call('HSET', KEYS[1], 'showParticipantScore', ARGV[5]) end
if invalidate then redis.call('HSET', KEYS[1], 'resultsInvalidated', '1') end
return {nextVersion, encoded, encodedScores, invalidate and 1 or 0}
`;
