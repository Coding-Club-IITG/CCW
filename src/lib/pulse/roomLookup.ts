import { err, ok } from "@/lib/api/result";
import {
  PULSE_DEFAULT_ALLOW_LATE_JOIN,
  PULSE_DEFAULT_MAX_PARTICIPANTS,
  type PulseQuizStatus,
} from "@/lib/pulse/constants";

type JoinQuiz = {
  status: PulseQuizStatus;
  registration?: {
    maxParticipants?: number;
    allowLateJoin?: boolean;
    allowIITGAccounts?: boolean;
  };
  participantCount?: number;
};

// Read projection of the Phase 3.4/3.5 participant record.
export type ParticipantJoinState = {
  registration?: string;
  removed?: boolean;
  blocked?: boolean;
};

export type PulseEntryState =
  | "pre_lobby"
  | "registration"
  | "waiting"
  | "live"
  | "paused"
  | "interaction_locked";

export const PULSE_ACCESS_ENDED_MESSAGE = "Your access to this quiz has ended.";

export const PULSE_ENTRY_MESSAGES: Record<PulseEntryState, string> = {
  pre_lobby: "Registration opens soon",
  registration: "Registration is open",
  waiting: "Waiting for the quiz to start",
  live: "The quiz is live",
  paused: "This quiz is currently paused",
  interaction_locked: "Responses are now closed",
};

export function resolvePulseEntry(
  quiz: JoinQuiz,
  participant?: ParticipantJoinState,
) {
  if (participant?.blocked) return err("FORBIDDEN", PULSE_ACCESS_ENDED_MESSAGE);
  switch (quiz.status) {
    case "completed":
    case "cancelled":
    case "archived":
      return err("CONFLICT", "This quiz has ended");
    case "draft":
    case "scheduled":
      return ok<PulseEntryState>("pre_lobby");
    case "lobby_open":
    case "live":
    case "paused":
    case "interaction_locked":
      break;
    default:
      return err(
        "SERVICE_UNAVAILABLE",
        "Quiz state is temporarily unavailable",
      );
  }

  const registered =
    participant?.registration === "registered" && !participant.removed;
  if (registered)
    return ok<PulseEntryState>(
      quiz.status === "lobby_open" ? "waiting" : quiz.status,
    );

  if (
    quiz.status !== "lobby_open" &&
    !(
      quiz.status === "live" &&
      (quiz.registration?.allowLateJoin ?? PULSE_DEFAULT_ALLOW_LATE_JOIN)
    )
  )
    return err("CONFLICT", "This quiz has started and registration is closed");
  if (quiz.registration?.allowIITGAccounts === false)
    return err("FORBIDDEN", "IITG registration is closed for this quiz");
  if (
    (quiz.participantCount ?? 0) >=
    (quiz.registration?.maxParticipants ?? PULSE_DEFAULT_MAX_PARTICIPANTS)
  )
    return err("CONFLICT", "This quiz is full");
  return ok<PulseEntryState>("registration");
}
