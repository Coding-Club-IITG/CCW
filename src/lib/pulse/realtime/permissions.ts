import {
  pulseIdSchema,
  type PulseActorRole,
  type PulseVerifiedActor,
} from "@/lib/pulse/realtime/protocol";

/* ---------- Viewer model ---------- */

export const PULSE_ROOM_AUDIENCES = [
  "hosts",
  "presenter",
  "participants",
  "presenter-view",
] as const;
export type PulseRoomAudience = (typeof PULSE_ROOM_AUDIENCES)[number];

export type PulseViewerKind =
  | "host"
  | "presenter"
  | "presenter-view"
  | "participant"
  | "guest";

export type PulseViewer = {
  quizId: string;
  actor: PulseVerifiedActor;
  /** True only when this verified host currently holds the presenter claim for the quiz. */
  isPresenter: boolean;
  /** True when the connection is a shared-screen / presenter-view session. */
  isPresenterView?: boolean;
};

export function isHostRole(role: PulseActorRole): boolean {
  return role === "owner" || role === "cohost" || role === "admin";
}

export function resolveViewerKind(viewer: PulseViewer): PulseViewerKind {
  if (viewer.isPresenterView && isHostRole(viewer.actor.role)) {
    return "presenter-view";
  }
  if (isHostRole(viewer.actor.role)) {
    return viewer.isPresenter ? "presenter" : "host";
  }
  return viewer.actor.role === "guest" ? "guest" : "participant";
}

/** Stable identity key for revoking/refreshing access across all of a user's open tabs. */
export function viewerIdentityKey(
  quizId: string,
  actor: Pick<PulseVerifiedActor, "kind" | "id">,
): string {
  return `${quizId}:${actor.kind}:${actor.id}`;
}

/* ---------- Explicit permission table ---------- */

export type PulseViewerPermissions = {
  rooms: readonly ("base" | PulseRoomAudience)[];
  canManageQuiz: boolean;
  canClaimPresenter: boolean;
  canControlPresenter: boolean;
  canSeeHostEvents: boolean;
  canSeeParticipantEmails: boolean;
  canSeeRegistrationResponses: boolean;
  canSeeAnonymousAuthor: boolean;
  canSeeUnrevealedAnswers: boolean;
  canSubmitResponse: boolean;
  canSeeAggregates: boolean;
  canSeeSelfState: boolean;
};

export const PULSE_VIEWER_PERMISSIONS: Readonly<
  Record<PulseViewerKind, PulseViewerPermissions>
> = {
  host: {
    rooms: ["base", "hosts", "presenter-view"],
    canManageQuiz: true,
    canClaimPresenter: true,
    canControlPresenter: false,
    canSeeHostEvents: true,
    canSeeParticipantEmails: true,
    canSeeRegistrationResponses: true,
    canSeeAnonymousAuthor: true,
    canSeeUnrevealedAnswers: true,
    canSubmitResponse: false,
    canSeeAggregates: true,
    canSeeSelfState: false,
  },
  presenter: {
    rooms: ["base", "hosts", "presenter", "presenter-view"],
    canManageQuiz: true,
    canClaimPresenter: true,
    canControlPresenter: true,
    canSeeHostEvents: true,
    canSeeParticipantEmails: true,
    canSeeRegistrationResponses: true,
    canSeeAnonymousAuthor: true,
    canSeeUnrevealedAnswers: true,
    canSubmitResponse: false,
    canSeeAggregates: true,
    canSeeSelfState: false,
  },
  // Shared screen: intentionally excludes emails, registration answers, anonymous authors & unrevealed answers.
  "presenter-view": {
    rooms: ["base", "presenter-view"],
    canManageQuiz: false,
    canClaimPresenter: false,
    canControlPresenter: false,
    canSeeHostEvents: false,
    canSeeParticipantEmails: false,
    canSeeRegistrationResponses: false,
    canSeeAnonymousAuthor: false,
    canSeeUnrevealedAnswers: false,
    canSubmitResponse: false,
    canSeeAggregates: true,
    canSeeSelfState: false,
  },
  participant: {
    rooms: ["base", "participants"],
    canManageQuiz: false,
    canClaimPresenter: false,
    canControlPresenter: false,
    canSeeHostEvents: false,
    canSeeParticipantEmails: false,
    canSeeRegistrationResponses: false,
    canSeeAnonymousAuthor: false,
    canSeeUnrevealedAnswers: false,
    canSubmitResponse: true,
    canSeeAggregates: true,
    canSeeSelfState: true,
  },
  guest: {
    rooms: ["base", "participants"],
    canManageQuiz: false,
    canClaimPresenter: false,
    canControlPresenter: false,
    canSeeHostEvents: false,
    canSeeParticipantEmails: false,
    canSeeRegistrationResponses: false,
    canSeeAnonymousAuthor: false,
    canSeeUnrevealedAnswers: false,
    canSubmitResponse: true,
    canSeeAggregates: true,
    canSeeSelfState: true,
  },
};

export function getViewerPermissions(
  viewer: PulseViewer,
): PulseViewerPermissions {
  return PULSE_VIEWER_PERMISSIONS[resolveViewerKind(viewer)];
}

/* ---------- Server-derived Socket.IO room names ---------- */

export function pulseQuizRoom(quizId: string): string {
  const valid = pulseIdSchema.parse(quizId);
  return `pulse:quiz:${valid}`;
}

export function pulseQuizRoleRoom(
  quizId: string,
  audience: PulseRoomAudience,
): string {
  return `${pulseQuizRoom(quizId)}:${audience}`;
}

/**
 * Computes the exact Socket.IO room names a verified viewer may join.
 * Clients may never supply room names directly.
 */
export function deriveRoomsForViewer(viewer: PulseViewer): string[] {
  const base = pulseQuizRoom(viewer.quizId);
  const perms = getViewerPermissions(viewer);
  return perms.rooms.map((room) =>
    room === "base" ? base : pulseQuizRoleRoom(viewer.quizId, room),
  );
}

/* ---------- Command permission mapping ---------- */

export const PULSE_COMMAND_PERMISSION_CHECKS: Readonly<
  Record<string, (perms: PulseViewerPermissions) => boolean>
> = {
  "quiz.start": (p) => p.canManageQuiz,
  "quiz.pause": (p) => p.canManageQuiz,
  "quiz.resume": (p) => p.canManageQuiz,
  "quiz.end": (p) => p.canManageQuiz,
  "quiz.reveal_answer": (p) => p.canManageQuiz,
  "presenter.claim": (p) => p.canClaimPresenter,
  "presenter.navigate": (p) => p.canControlPresenter,
  // Phase 5.1 presenter controls; the presenter service also checks the lease.
  "presenter.release": (p) => p.canControlPresenter,
  "presenter.renew": (p) => p.canControlPresenter,
  "presenter.handoff": (p) => p.canControlPresenter,
  "quiz.close_responses": (p) => p.canManageQuiz,
  "quiz.reveal": (p) => p.canManageQuiz,
  "participant.remove": (p) => p.canManageQuiz,
  "participant.block": (p) => p.canManageQuiz,
  "participant.unblock": (p) => p.canManageQuiz,
  "participant.submit": (p) => p.canSubmitResponse,
  // Test-only dummy counter command used in Phase 4.1/4.2 fixtures.
  "counter.increment": () => true,
};

export function canViewerPerformCommand(
  viewer: PulseViewer,
  command: string,
): boolean {
  const check = PULSE_COMMAND_PERMISSION_CHECKS[command];
  if (!check) return false;
  return check(getViewerPermissions(viewer));
}
