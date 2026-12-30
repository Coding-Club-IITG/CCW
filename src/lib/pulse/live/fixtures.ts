import {
  beginSubmit,
  EMPTY_ANSWER_STATE,
  syncAnswer,
  toggleOption,
  type PulseAnswerState,
} from "@/lib/pulse/live/answerController";
import {
  hostActionCommand,
  nextSlideId,
  type PulseHostAction,
} from "@/lib/pulse/live/hostControls";
import { readPulseLiveView } from "@/lib/pulse/live/liveView";
import {
  createPulseMockSession,
  defaultMockSessionOptions,
  type PulseMockConnection,
  type PulseMockSession,
  type PulseMockSessionOptions,
} from "@/lib/pulse/live/mockSession";
import type { PulseAck } from "@/lib/pulse/realtime/protocol";

/*
 * Named states for the three live views, each reached by driving a mock
 * session the way a real quiz would get there. Used by the preview page's
 * fixture switcher, the component tests and the browser suite.
 */

export const PULSE_LIVE_SCENARIOS = [
  "lobby",
  "live-question",
  "paused",
  "pending-submission",
  "accepted",
  "locked",
  "revealed",
  "reconnecting",
  "completed",
] as const;
export type PulseLiveScenario = (typeof PULSE_LIVE_SCENARIOS)[number];

export const PULSE_LIVE_SCENARIO_LABELS: Record<PulseLiveScenario, string> = {
  lobby: "Lobby",
  "live-question": "Live question",
  paused: "Paused",
  "pending-submission": "Pending submission",
  accepted: "Accepted",
  locked: "Locked",
  revealed: "Revealed",
  reconnecting: "Reconnecting",
  completed: "Completed",
};

export type PulseLiveFixture = {
  scenario: PulseLiveScenario;
  session: PulseMockSession;
  /** The presenting host. */
  host: PulseMockConnection;
  /** A second host without control. */
  cohost: PulseMockConnection;
  projector: PulseMockConnection;
  participantA: PulseMockConnection;
  participantB: PulseMockConnection;
  /** Starting answer state for each participant's view. */
  answers: { participantA: PulseAnswerState; participantB: PulseAnswerState };
};

/** Runs a host action the way the Control Centre would. */
export async function runMockHostAction(
  connection: PulseMockConnection,
  action: PulseHostAction,
  extras: { deckOrder?: string[]; handoffTargetId?: string | null } = {},
): Promise<PulseAck> {
  const state = connection.store.getState();
  const view = readPulseLiveView(state);
  const command = hostActionCommand(action, view, {
    nextSlideId: nextSlideId(view, extras.deckOrder ?? []),
    handoffTargetId: extras.handoffTargetId ?? null,
  });
  if (!command) throw new Error(`Cannot build ${action} from this view.`);
  return connection.sendCommand(command.command, command.payload, undefined, {
    expectedVersion: state.lastReceivedVersion ?? undefined,
  });
}

/** Submits options for a participant and returns the reply. */
export async function submitMockAnswer(
  connection: PulseMockConnection,
  selectedOptions: number[],
  idempotencyKey?: string,
): Promise<PulseAck> {
  const view = readPulseLiveView(connection.store.getState());
  if (!view.question) throw new Error("No active question.");
  return connection.sendCommand(
    "participant.submit",
    {
      slideId: view.question.slideId,
      selectedOptions,
      baseRevision: view.self?.response?.revision ?? 0,
    },
    idempotencyKey,
  );
}

function answerFor(connection: PulseMockConnection): PulseAnswerState {
  const view = readPulseLiveView(connection.store.getState());
  return syncAnswer(
    EMPTY_ANSWER_STATE,
    view.question?.slideId ?? null,
    view.self?.response ?? null,
  );
}

async function expectOk(ack: Promise<PulseAck>) {
  const reply = await ack;
  if (!reply.ok) throw new Error(`Fixture step failed: ${reply.error.message}`);
  return reply;
}

export async function buildPulseLiveFixture(
  scenario: PulseLiveScenario,
  overrides: Partial<PulseMockSessionOptions> = {},
): Promise<PulseLiveFixture> {
  const session = createPulseMockSession(defaultMockSessionOptions(overrides));
  const [asha, ravi] = session.hosts;
  const [ishaan, meera] = session.participants;
  const host = session.connect({ kind: "host", actorId: asha.id });
  const cohost = session.connect({ kind: "host", actorId: ravi.id });
  const projector = session.connect({ kind: "projector", actorId: asha.id });
  const participantA = session.connect({
    kind: "participant",
    actorId: ishaan.id,
  });
  const participantB = session.connect({
    kind: "participant",
    actorId: meera.id,
  });
  const deckOrder = session.slides.map((slide) => slide.slideId);
  const fixture: PulseLiveFixture = {
    scenario,
    session,
    host,
    cohost,
    projector,
    participantA,
    participantB,
    answers: {
      participantA: EMPTY_ANSWER_STATE,
      participantB: EMPTY_ANSWER_STATE,
    },
  };

  await expectOk(runMockHostAction(host, "claim"));
  if (scenario === "lobby") return fixture;

  await expectOk(runMockHostAction(host, "start"));
  await expectOk(runMockHostAction(host, "next", { deckOrder }));
  const finish = () => {
    fixture.answers.participantA = answerFor(participantA);
    // Meera picks an option but never sends it.
    fixture.answers.participantB = toggleOption(
      answerFor(participantB),
      0,
      false,
    );
    return fixture;
  };
  if (scenario === "live-question") return finish();

  if (scenario === "pending-submission") {
    finish();
    const draft = toggleOption(fixture.answers.participantA, 1, false);
    const started = beginSubmit(
      draft,
      { connected: true, responsesOpen: true },
      "fixture-pending-key",
    );
    if (started) fixture.answers.participantA = started.state;
    return fixture;
  }

  await expectOk(submitMockAnswer(participantA, [1]));
  if (scenario === "accepted") return finish();
  if (scenario === "reconnecting") {
    finish();
    participantA.drop();
    return fixture;
  }
  if (scenario === "paused") {
    await expectOk(runMockHostAction(host, "pause"));
    return finish();
  }

  await expectOk(runMockHostAction(host, "close_responses"));
  if (scenario === "locked") return finish();

  await expectOk(runMockHostAction(host, "reveal_answer"));
  await expectOk(runMockHostAction(host, "reveal_results"));
  if (scenario === "revealed") return finish();

  await expectOk(runMockHostAction(host, "lock_interaction"));
  await expectOk(runMockHostAction(host, "complete"));
  return finish();
}
