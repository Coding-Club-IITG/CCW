import { describe, expect, it } from "vitest";

import {
  PULSE_VIEWER_PERMISSIONS,
  canViewerPerformCommand,
  deriveRoomsForViewer,
  pulseQuizRoleRoom,
  pulseQuizRoom,
  resolveViewerKind,
  type PulseViewer,
} from "@/lib/pulse/realtime/permissions";

const hostViewer: PulseViewer = {
  quizId: "A",
  actor: { kind: "host", id: "H", role: "owner" },
  isPresenter: false,
};
const presenterViewer: PulseViewer = {
  quizId: "A",
  actor: { kind: "host", id: "H", role: "owner" },
  isPresenter: true,
};
const presenterViewViewer: PulseViewer = {
  quizId: "A",
  actor: { kind: "host", id: "H", role: "owner" },
  isPresenter: false,
  isPresenterView: true,
};
const participantViewer: PulseViewer = {
  quizId: "A",
  actor: { kind: "participant", id: "P1", role: "participant" },
  isPresenter: false,
};
const guestViewer: PulseViewer = {
  quizId: "A",
  actor: { kind: "guest", id: "P2", role: "guest" },
  isPresenter: false,
};

describe("Pulse realtime permissions & room mapping", () => {
  it("resolves viewer kinds accurately and ignores presenter flag on non-hosts", () => {
    expect(resolveViewerKind(hostViewer)).toBe("host");
    expect(resolveViewerKind(presenterViewer)).toBe("presenter");
    expect(resolveViewerKind(presenterViewViewer)).toBe("presenter-view");
    expect(resolveViewerKind(participantViewer)).toBe("participant");
    expect(resolveViewerKind(guestViewer)).toBe("guest");
    expect(
      resolveViewerKind({ ...participantViewer, isPresenter: true }),
    ).toBe("participant");
    expect(
      resolveViewerKind({ ...guestViewer, isPresenterView: true }),
    ).toBe("guest");
  });

  it("derives exact server-side Socket.IO room names per viewer role", () => {
    expect(pulseQuizRoom("A")).toBe("pulse:quiz:A");
    expect(pulseQuizRoleRoom("A", "hosts")).toBe("pulse:quiz:A:hosts");
    expect(deriveRoomsForViewer(hostViewer)).toEqual([
      "pulse:quiz:A",
      "pulse:quiz:A:hosts",
      "pulse:quiz:A:presenter-view",
    ]);
    expect(deriveRoomsForViewer(presenterViewer)).toEqual([
      "pulse:quiz:A",
      "pulse:quiz:A:hosts",
      "pulse:quiz:A:presenter",
      "pulse:quiz:A:presenter-view",
    ]);
    expect(deriveRoomsForViewer(presenterViewViewer)).toEqual([
      "pulse:quiz:A",
      "pulse:quiz:A:presenter-view",
    ]);
    expect(deriveRoomsForViewer(participantViewer)).toEqual([
      "pulse:quiz:A",
      "pulse:quiz:A:participants",
    ]);
    expect(deriveRoomsForViewer(guestViewer)).toEqual([
      "pulse:quiz:A",
      "pulse:quiz:A:participants",
    ]);
  });

  it("keeps restricted capabilities off presenter-view, participant, and guest", () => {
    for (const kind of ["presenter-view", "participant", "guest"] as const) {
      expect(PULSE_VIEWER_PERMISSIONS[kind]).toMatchObject({
        canManageQuiz: false,
        canSeeHostEvents: false,
        canSeeParticipantEmails: false,
        canSeeRegistrationResponses: false,
        canSeeAnonymousAuthor: false,
        canSeeUnrevealedAnswers: false,
      });
    }
    expect(PULSE_VIEWER_PERMISSIONS.host.canSeeParticipantEmails).toBe(true);
    expect(PULSE_VIEWER_PERMISSIONS.presenter.canControlPresenter).toBe(true);
    expect(PULSE_VIEWER_PERMISSIONS.host.canControlPresenter).toBe(false);
  });

  it("enforces command authorization by viewer role and rejects unknown commands", () => {
    expect(canViewerPerformCommand(hostViewer, "quiz.start")).toBe(true);
    expect(canViewerPerformCommand(hostViewer, "presenter.navigate")).toBe(
      false,
    );
    expect(canViewerPerformCommand(presenterViewer, "presenter.navigate")).toBe(
      true,
    );
    expect(canViewerPerformCommand(presenterViewViewer, "quiz.start")).toBe(
      false,
    );
    expect(canViewerPerformCommand(participantViewer, "participant.remove")).toBe(
      false,
    );
    expect(canViewerPerformCommand(participantViewer, "participant.submit")).toBe(
      true,
    );
    expect(canViewerPerformCommand(guestViewer, "participant.submit")).toBe(true);
    expect(canViewerPerformCommand(hostViewer, "unknown.command")).toBe(false);
  });
});
