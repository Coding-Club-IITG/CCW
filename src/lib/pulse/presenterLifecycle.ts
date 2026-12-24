import { canTransitionPulseQuiz } from "./constants";
import { pulseCompleteDeckSchema, type PulseSlide } from "./deckSchemas";

export type PresenterAction =
  | { type: "start" | "complete" }
  | { type: "navigate"; slideId: string }
  | { type: "close"; scope: "slide" | "quiz" }
  | { type: "reveal"; kind: "answer" | "results" | "ranking" };

type LifecycleState = {
  status: string;
  activeSlideId?: string | null;
  order?: readonly string[];
  closed?: readonly string[];
};

type Reveal = Extract<PresenterAction, { type: "reveal" }>["kind"];
type Plan = {
  status: "live" | "interaction_locked" | "completed";
  activeSlideId?: string;
  order?: readonly string[];
  closed?: readonly string[];
  reveal?: Reveal;
};

export function planPresenterLifecycle(
  state: LifecycleState,
  rawDeck: unknown,
  action: PresenterAction,
  shuffle: (slides: PulseSlide[]) => PulseSlide[] = (slides) => slides,
): Plan | null {
  const parsed = pulseCompleteDeckSchema.safeParse(rawDeck);
  if (!parsed.success || parsed.data.delivery.mode !== "host-paced")
    return null;
  const { slides, settings } = parsed.data;
  if (slides.some(({ type }) => type === "qa")) return null;

  if (action.type === "start") {
    if (
      state.status !== "lobby_open" ||
      !canTransitionPulseQuiz("lobby_open", "live")
    )
      return null;
    const sorted = [...slides].sort((a, b) => a.order - b.order);
    let order = sorted.map(({ slideId }) => slideId);
    if (
      settings.randomization.enabled &&
      settings.randomization.randomizeQuestions
    ) {
      const questions = shuffle(sorted.filter(({ type }) => type === "mcq"));
      order = sorted.map((slide) =>
        slide.type === "mcq" ? questions.shift()!.slideId : slide.slideId,
      );
    }
    return { status: "live", activeSlideId: order[0], order, closed: [] };
  }

  if (state.status !== "live" && state.status !== "interaction_locked")
    return null;
  if (action.type === "complete") {
    if (!canTransitionPulseQuiz(state.status, "completed")) return null;
    return {
      status: "completed",
      ...(settings.leaderboard.enabled && settings.leaderboard.showAtEnd
        ? { reveal: "ranking" }
        : {}),
    };
  }
  const slide = slides.find(({ slideId }) => slideId === state.activeSlideId);
  if (!slide) return null;
  const isClosed = state.closed?.includes(slide.slideId) ?? false;
  const closed = isClosed
    ? state.closed
    : [...(state.closed ?? []), slide.slideId];

  if (action.type === "navigate") {
    if (state.status !== "live" || !state.order) return null;
    const index = state.order.indexOf(slide.slideId);
    if (
      index < 0 ||
      state.order[index + 1] !== action.slideId ||
      !slides.some(({ slideId }) => slideId === action.slideId)
    )
      return null;
    return { status: "live", activeSlideId: action.slideId, closed };
  }

  if (action.type === "close") {
    if (state.status !== "live") return null;
    if (action.scope === "quiz") {
      if (!canTransitionPulseQuiz(state.status, "interaction_locked"))
        return null;
      return { status: "interaction_locked", closed };
    }
    if (slide.type !== "mcq" || isClosed) return null;
    return {
      status: "live",
      closed,
      ...(settings.leaderboard.enabled &&
      settings.leaderboard.showAfterQuestions.includes(slide.slideId)
        ? { reveal: "ranking" }
        : {}),
    };
  }

  if (
    action.type !== "reveal" ||
    (!isClosed && state.status !== "interaction_locked")
  )
    return null;
  if (action.kind === "ranking") {
    if (!settings.leaderboard.enabled || !settings.leaderboard.showManually)
      return null;
  } else if (
    slide.type !== "mcq" ||
    (action.kind === "answer" &&
      (slide.content.poll || !settings.reveal.showCorrectAnswer))
  ) {
    return null;
  }
  return { status: state.status, reveal: action.kind };
}
