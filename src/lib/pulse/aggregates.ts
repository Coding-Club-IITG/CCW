import { checkSelection, type McqContent } from "./scoring";
import { pulseIdSchema } from "./realtime/protocol";
import type { createPulseLiveState } from "./realtime/liveState";
import type { PulseSlide } from "./deckSchemas";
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
    revision > 1_000_001 ||
    !selectedOptions?.length
  )
    throw new RangeError("Invalid accepted response");
  return {
    participantId: pulseIdSchema.parse(participantId),
    revision,
    selectedOptions: [...selectedOptions],
    correct: checkSelection(content, selectedOptions),
  };
}

export type Contribution = ReturnType<typeof contribution>;

export function createPulseAggregates(
  live: ReturnType<typeof createPulseLiveState>,
  loadSlides: (quizId: string) => readonly PulseSlide[],
) {
  function question(quizId: string, slideId: string) {
    const slide = loadSlides(quizId).find((s) => s.slideId === slideId);
    if (slide?.type !== "mcq") throw new Error("Missing Pulse question");
    return slide.content;
  }
  return {
    async onResponseChanged({
      quizId,
      slideId,
      participantId,
      next,
    }: PulseResponseChange) {
      const content = question(quizId, slideId);
      return live.commitResults(quizId, emptyChart(slideId, content), [
        contribution(content, participantId, next),
      ]);
    },
    async readChart(quizId: string, slideId: string) {
      const content = question(quizId, slideId);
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
if source.activeSlideId ~= chart.slideId or
   (source.status ~= 'live' and source.status ~= 'paused' and source.status ~= 'interaction_locked') then
  return false
end
local writes = {}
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
for _, entry in ipairs(changes) do
  local field = 'p:' .. entry.participantId
  if seen[field] then error('Duplicate participant in Pulse batch') end
  seen[field] = true
  local raw = redis.call('HGET', KEYS[2], field)
  local old = raw and cjson.decode(raw)
  if not old or old.revision < entry.revision then
    if old then count(old, -1) end
    count(entry, 1)
    writes[#writes + 1] = field
    writes[#writes + 1] = cjson.encode(entry)
  end
end
if #writes == 0 then return false end
if chart.participantCount < 0 or chart.participantCount > ${PULSE_DECK_LIMITS.maxParticipants} then
  return redis.error_reply('Invalid Pulse respondent count')
end
local encoded = cjson.encode(chart)
local nextVersion = tonumber(version) + 1
if nextVersion > 9007199254740991 then return redis.error_reply('Invalid Pulse version') end
redis.call('HSET', KEYS[2], 'chart', encoded, unpack(writes))
redis.call('HSET', KEYS[1], 'version', string.format('%.0f', nextVersion), 'chart', encoded)
return {nextVersion, encoded}
`;
