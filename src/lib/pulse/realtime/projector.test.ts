import { describe, expect, it } from "vitest";

import type { PulseViewer } from "@/lib/pulse/realtime/permissions";
import {
  projectEvent,
  projectSnapshot,
  type PulseSourceEvent,
  type PulseSourceQuizState,
} from "@/lib/pulse/realtime/projector";

const sourceState: PulseSourceQuizState = {
  quizId: "A",
  version: 10,
  serverTime: "2026-12-22T10:00:00Z",
  status: "live",
  showParticipantScore: true,
  activeSlideId: "s2",
  question: {
    slideId: "s2",
    prompt: "2 + 2?",
    options: ["3", "4"],
    correctOptions: [1],
    answerRevealed: false,
  },
  aggregates: {
    participantCount: 2,
    optionCounts: { "0": 0, "1": 2 },
  },
  participants: [
    {
      participantId: "part-1",
      actorId: "P1",
      displayName: "Participant One",
      email: "p1.secret@iitg.ac.in",
      registrationResponses: { team: "P1-PRIVATE-REG" },
      removed: false,
      blocked: false,
      score: 100,
      selectedOptions: [1],
    },
    {
      participantId: "part-2",
      actorId: "P2",
      displayName: "Guest Two",
      email: "p2.secret@iitg.ac.in",
      registrationResponses: { team: "P2-PRIVATE-REG" },
      removed: false,
      blocked: false,
      score: 50,
      selectedOptions: [0],
    },
  ],
  qaEntries: [
    {
      entryId: "qa-1",
      text: "Anonymous question",
      anonymous: true,
      authorId: "P1",
      authorDisplayName: "AnonAuthorHidden",
      authorEmail: "anon.author@iitg.ac.in",
      upvotes: 3,
    },
    {
      entryId: "qa-2",
      text: "Public question",
      anonymous: false,
      authorId: "P2",
      authorDisplayName: "Guest Two",
      authorEmail: "p2.publicqa@iitg.ac.in",
      upvotes: 1,
    },
  ],
  internal: { serverOnlySecret: "TOP_SECRET_INTERNAL" },
};

const viewers: Record<string, PulseViewer> = {
  host: {
    quizId: "A",
    actor: { kind: "host", id: "H", role: "owner" },
    isPresenter: false,
  },
  presenter: {
    quizId: "A",
    actor: { kind: "host", id: "H", role: "owner" },
    isPresenter: true,
  },
  presenterView: {
    quizId: "A",
    actor: { kind: "host", id: "H", role: "owner" },
    isPresenter: false,
    isPresenterView: true,
  },
  p1: {
    quizId: "A",
    actor: { kind: "participant", id: "P1", role: "participant" },
    isPresenter: false,
  },
  p2: {
    quizId: "A",
    actor: { kind: "guest", id: "P2", role: "guest" },
    isPresenter: false,
  },
};

describe("Pulse realtime snapshot & event projectors", () => {
  it("hides scores and live charts unless the viewer is permitted", () => {
    const hidden = {
      ...sourceState,
      showParticipantScore: false,
      aggregates: { ...sourceState.aggregates!, slideId: "s2" },
    };
    const participant = projectSnapshot(viewers.p1, hidden);
    expect(participant.state?.self).not.toHaveProperty("score");
    expect(participant.state).not.toHaveProperty("aggregates");
    expect(
      projectSnapshot(viewers.presenterView, hidden).state,
    ).not.toHaveProperty("aggregates");
    expect(projectSnapshot(viewers.host, hidden).state?.aggregates).toEqual(
      hidden.aggregates,
    );
  });
  it("drops malformed public result fields including nested private data", () => {
    const results = {
      rankings: [
        { rank: 1, displayName: "Player", score: 75, email: "private" },
      ],
    };
    expect(
      projectSnapshot(viewers.p1, { ...sourceState, presenterResults: results })
        .state,
    ).not.toHaveProperty("results");
    expect(
      projectEvent(viewers.p1, {
        quizId: "A",
        version: 11,
        eventId: "r",
        serverTime: sourceState.serverTime,
        type: "quiz.results.updated",
        audience: "base",
        payload: { slideId: "s2", results },
      }),
    ).toBeNull();
  });
  it("projects management fields for host/presenter while stripping internal state", () => {
    for (const viewer of [viewers.host, viewers.presenter]) {
      const json = JSON.stringify(projectSnapshot(viewer, sourceState));
      expect(json).toContain("p1.secret@iitg.ac.in");
      expect(json).toContain("P1-PRIVATE-REG");
      expect(json).toContain("AnonAuthorHidden");
      expect(json).toContain("correctOptions");
      expect(json).not.toContain("TOP_SECRET_INTERNAL");
    }
  });

  it("strips private emails, registration answers, anonymous authors, and unrevealed answers from presenter-view", () => {
    const json = JSON.stringify(
      projectSnapshot(viewers.presenterView, sourceState),
    );
    expect(json).not.toContain("p1.secret@iitg.ac.in");
    expect(json).not.toContain("p2.secret@iitg.ac.in");
    expect(json).not.toContain("P1-PRIVATE-REG");
    expect(json).not.toContain("P2-PRIVATE-REG");
    expect(json).not.toContain("AnonAuthorHidden");
    expect(json).not.toContain("anon.author@iitg.ac.in");
    expect(json).not.toContain("p2.publicqa@iitg.ac.in");
    expect(json).not.toContain("correctOptions");
    expect(json).not.toContain("TOP_SECRET_INTERNAL");
    expect(json).toContain("Guest Two"); // non-anonymous Q&A author display name allowed
    expect(json).toContain("participantCount");
    expect(json).not.toContain("optionCounts");
  });

  it("isolates personal state between P1 and P2 and leaks zero restricted fields", () => {
    const p1Snap = projectSnapshot(viewers.p1, sourceState);
    const p2Snap = projectSnapshot(viewers.p2, sourceState);
    expect(p1Snap.state?.aggregates).toEqual({ participantCount: 2 });
    const p1Json = JSON.stringify(p1Snap);
    const p2Json = JSON.stringify(p2Snap);

    // P1 sees own score/selection only, never P2's or any private fields.
    expect(p1Snap.state?.self).toEqual({
      participantId: "part-1",
      displayName: "Participant One",
      score: 100,
      selectedOptions: [1],
    });
    expect(p1Json).not.toContain("p1.secret@iitg.ac.in");
    expect(p1Json).not.toContain("p2.secret@iitg.ac.in");
    expect(p1Json).not.toContain("P1-PRIVATE-REG");
    expect(p1Json).not.toContain("P2-PRIVATE-REG");
    expect(p1Json).not.toContain("AnonAuthorHidden");
    expect(p1Json).not.toContain("correctOptions");
    expect(p1Json).not.toContain("TOP_SECRET_INTERNAL");
    expect(p1Json).not.toContain("part-2");

    // P2 sees own score/selection only, never P1's or any private fields.
    expect(p2Snap.state?.self).toEqual({
      participantId: "part-2",
      displayName: "Guest Two",
      score: 50,
      selectedOptions: [0],
    });
    expect(p2Json).not.toContain("part-1");
    expect(p2Json).not.toContain("P1-PRIVATE-REG");
    expect(p2Json).not.toContain("P2-PRIVATE-REG");
    expect(p2Json).not.toContain("p1.secret@iitg.ac.in");
    expect(p2Json).not.toContain("p2.secret@iitg.ac.in");
    expect(p2Json).not.toContain("AnonAuthorHidden");
    expect(p2Json).not.toContain("correctOptions");
  });

  it("includes correctOptions only once answerRevealed is true", () => {
    const revealed: PulseSourceQuizState = {
      ...sourceState,
      question: { ...sourceState.question!, answerRevealed: true },
    };
    const p1Json = JSON.stringify(projectSnapshot(viewers.p1, revealed));
    expect(p1Json).toContain('"correctOptions":[1]');
  });

  it("filters incremental events by audience, quizId, and target actor", () => {
    const hostEvent: PulseSourceEvent = {
      eventId: "e12",
      quizId: "A",
      version: 12,
      type: "host.moderation",
      serverTime: "2026-12-22T10:00:02Z",
      audience: "hosts",
      payload: { flaggedEmail: "secret@iitg.ac.in" },
    };
    expect(projectEvent(viewers.host, hostEvent)).not.toBeNull();
    expect(projectEvent(viewers.presenterView, hostEvent)).toBeNull();
    expect(projectEvent(viewers.p1, hostEvent)).toBeNull();

    const selfEvent: PulseSourceEvent = {
      eventId: "e13",
      quizId: "A",
      version: 13,
      type: "participant.scored",
      serverTime: "2026-12-22T10:00:03Z",
      audience: "self",
      targetActorId: "P1",
      payload: {
        score: 100,
        showParticipantScore: true,
        email: "must-be-stripped@iitg.ac.in",
        correctOptions: [1],
      },
    };
    const toP1 = projectEvent(viewers.p1, selfEvent);
    expect(
      projectEvent(viewers.p1, { ...selfEvent, payload: { score: 100 } }),
    ).toBeNull();
    expect(toP1?.payload).toEqual({ score: 100 });
    expect(toP1).not.toBeNull();
    expect(JSON.stringify(toP1)).not.toContain("must-be-stripped");
    expect(JSON.stringify(toP1)).not.toContain("correctOptions");
    expect(projectEvent(viewers.p2, selfEvent)).toBeNull();
    expect(projectEvent(viewers.host, selfEvent)).toBeNull();

    // Cross-quiz event never leaks.
    expect(
      projectEvent(viewers.host, { ...hostEvent, quizId: "B" }),
    ).toBeNull();
  });
});
