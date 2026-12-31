import type { PulseLiveView } from "@/lib/pulse/live/liveView";

/*
 * Host Control Centre actions and the 5.1 commands behind them. The server
 * decides; these rules only keep buttons that would certainly be refused
 * disabled, and say why.
 */

export const PULSE_HOST_ACTIONS = [
  "claim",
  "release",
  "handoff",
  "start",
  "pause",
  "resume",
  "next",
  "close_responses",
  "lock_interaction",
  "reveal_answer",
  "reveal_results",
  "reveal_ranking",
  "complete",
] as const;
export type PulseHostAction = (typeof PULSE_HOST_ACTIONS)[number];

export const PULSE_HOST_ACTION_LABELS: Record<PulseHostAction, string> = {
  claim: "Claim control",
  release: "Release control",
  handoff: "Hand off",
  start: "Start quiz",
  pause: "Pause",
  resume: "Resume",
  next: "Next slide",
  close_responses: "Close responses",
  lock_interaction: "Lock interaction",
  reveal_answer: "Reveal answer",
  reveal_results: "Show results",
  reveal_ranking: "Show leaderboard",
  complete: "End quiz",
};

export type PulseHostContext = {
  /** The next slide in the server's order, or null at the end. */
  nextSlideId: string | null;
  /** Slides whose responses are closed, when known. */
  activeSlideClosed: boolean;
  /** A host action is waiting for its reply. */
  pending: PulseHostAction | null;
  /** Hand-off target selected in the UI. */
  handoffTargetId: string | null;
};

export type PulseHostActionState = { enabled: boolean; reason: string | null };

const PRESENTING = new Set([
  "lobby_open",
  "live",
  "paused",
  "interaction_locked",
]);

function no(reason: string): PulseHostActionState {
  return { enabled: false, reason };
}
const yes: PulseHostActionState = { enabled: true, reason: null };

export function isPresenterView(view: PulseLiveView): boolean {
  return view.role === "presenter" && view.presenter.ownershipId !== null;
}

/** Availability of every action for this host, with a reason when disabled. */
export function hostActionStates(
  view: PulseLiveView,
  context: PulseHostContext,
): Record<PulseHostAction, PulseHostActionState> {
  const states = {} as Record<PulseHostAction, PulseHostActionState>;
  const presenting = isPresenterView(view);
  const status = view.status;
  const question = view.question;
  const closed = context.activeSlideClosed || !view.responsesOpen;

  for (const action of PULSE_HOST_ACTIONS) {
    states[action] = ((): PulseHostActionState => {
      if (!view.connected) return no("Waiting for the connection.");
      if (view.role !== "host" && view.role !== "presenter")
        return no("Only hosts can control the quiz.");
      if (context.pending) return no("Waiting for the previous action.");
      if (!status || !PRESENTING.has(status))
        return no("The quiz is not running.");

      if (action === "claim") {
        if (presenting) return no("You already have control.");
        if (view.presenter.activePresenterId)
          return no("Another host is presenting.");
        return yes;
      }
      if (!presenting) return no("Claim control first.");

      switch (action) {
        case "release":
          return yes;
        case "handoff":
          return context.handoffTargetId ? yes : no("Choose a host first.");
        case "start":
          return status === "lobby_open" ? yes : no("The quiz has started.");
        case "pause":
          return status === "live" ? yes : no("The quiz is not live.");
        case "resume":
          return status === "paused" ? yes : no("The quiz is not paused.");
        case "next":
          if (status !== "live") return no("The quiz is not live.");
          return context.nextSlideId ? yes : no("This is the last slide.");
        case "close_responses":
          if (status !== "live") return no("The quiz is not live.");
          if (!question) return no("This slide has no question.");
          return context.activeSlideClosed
            ? no("Responses are already closed.")
            : yes;
        case "lock_interaction":
          return status === "live" ? yes : no("The quiz is not live.");
        case "reveal_answer":
        case "reveal_results":
          if (status !== "live" && status !== "interaction_locked")
            return no("The quiz is not running.");
          if (!question) return no("This slide has no question.");
          if (status !== "interaction_locked" && !closed)
            return no("Close responses first.");
          if (action === "reveal_answer" && question.answerRevealed)
            return no("The answer is already revealed.");
          return yes;
        case "reveal_ranking":
          return status === "live" || status === "interaction_locked"
            ? yes
            : no("The quiz is not running.");
        case "complete":
          return status === "interaction_locked"
            ? yes
            : no("Lock interaction first.");
      }
      return no("Unavailable.");
    })();
  }
  return states;
}

export type PulseHostCommand = {
  command: string;
  payload: Record<string, unknown>;
};

/** The 5.1 command for `action`, or null when the view lacks what it needs. */
export function hostActionCommand(
  action: PulseHostAction,
  view: PulseLiveView,
  context: Pick<PulseHostContext, "nextSlideId" | "handoffTargetId">,
): PulseHostCommand | null {
  const { connectionId, ownershipId } = view.presenter;
  if (!connectionId) return null;
  if (action === "claim")
    return { command: "presenter.claim", payload: { connectionId } };
  if (!ownershipId) return null;
  const control = { connectionId, ownershipId };
  switch (action) {
    case "release":
      return { command: "presenter.release", payload: control };
    case "handoff":
      return context.handoffTargetId
        ? {
            command: "presenter.handoff",
            payload: { ...control, targetHostId: context.handoffTargetId },
          }
        : null;
    case "start":
      return { command: "quiz.start", payload: control };
    case "pause":
      return { command: "quiz.pause", payload: control };
    case "resume":
      return { command: "quiz.resume", payload: control };
    case "next":
      return context.nextSlideId
        ? {
            command: "presenter.navigate",
            payload: { ...control, slideId: context.nextSlideId },
          }
        : null;
    case "close_responses":
      return {
        command: "quiz.close_responses",
        payload: { ...control, scope: "slide" },
      };
    case "lock_interaction":
      return {
        command: "quiz.close_responses",
        payload: { ...control, scope: "quiz" },
      };
    case "reveal_answer":
      return {
        command: "quiz.reveal",
        payload: { ...control, kind: "answer" },
      };
    case "reveal_results":
      return {
        command: "quiz.reveal",
        payload: { ...control, kind: "results" },
      };
    case "reveal_ranking":
      return {
        command: "quiz.reveal",
        payload: { ...control, kind: "ranking" },
      };
    case "complete":
      return { command: "quiz.end", payload: control };
  }
}

/** The slide after the active one, from the server's order when it is known. */
export function nextSlideId(
  view: Pick<PulseLiveView, "activeSlideId" | "slideOrder">,
  deckOrder: readonly string[],
): string | null {
  const order = view.slideOrder ?? deckOrder;
  if (!view.activeSlideId) return null;
  const index = order.indexOf(view.activeSlideId);
  return index >= 0 ? (order[index + 1] ?? null) : null;
}
