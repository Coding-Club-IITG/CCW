import { it, expect, vi } from "vitest";
import { defaultPulseConfig } from "../deckSchemas";
import { createPulseScoring } from "../aggregates";
import { evaluateAnswerWindow } from "../responses/answerWindow";
import { nextSlideId } from "../live/hostControls";
import { createPresenterService, isPresenterCommand } from "./presenterService";
import {
  projectSnapshot,
  projectEvent,
  type PulseSourceQuizState,
} from "./projector";
import {
  pulseIncrementalEventSchema,
  type PulseVerifiedActor,
} from "./protocol";
import type { PulseChange, createPulseLiveState } from "./liveState";
import type { PulseCommandExecutionContext } from "./commandHandler";

type Op = PulseCommandExecutionContext<Record<string, unknown>>;
type Live = ReturnType<typeof createPulseLiveState>;
// Isolate command planning from Redis idempotency and the persistence layer.
vi.mock("./commandHandler", () => ({
  createPulseCommandHandler:
    ({ execute }: { execute: (op: Op) => unknown }) =>
    (msg: Omit<Op, "actor">, actor: PulseVerifiedActor) =>
      execute({ ...msg, actor }),
}));
const host = {
  quizId: "A",
  actor: { kind: "host", role: "owner", id: "H" },
  isPresenter: true,
} as const;
const person = {
  quizId: "A",
  actor: { kind: "participant", role: "participant", id: "P" },
  isPresenter: false,
} as const;
function harness() {
  let time = 100000;
  let state: PulseSourceQuizState = {
    quizId: "A",
    version: 1,
    status: "lobby_open",
    serverTime: new Date(time).toISOString(),
    activePresenterId: "H",
    presenterLease: { hostId: "H", ownershipId: "O", expiresAt: time + 60000 },
  };
  const config = defaultPulseConfig();
  config.settings.timer.perQuestionEnabled = true;
  const close = vi.fn(async () => {
    expect(state.answerWindow?.responsesOpen).toBe(false);
    state = { ...state, version: state.version + 1 };
    return {
      ok: true,
      status: "finalized",
      alreadyClosed: false,
      reason: "presenter",
      closedAt: new Date(time).toISOString(),
      respondents: 0,
    } as const;
  });
  const service = createPresenterService({
    now: () => time,
    liveState: {
      loadQuizState: async () => state,
      commit: async (
        op: Op,
        reduce: (s: PulseSourceQuizState) => PulseChange,
        check = true,
      ) => {
        const change = reduce(state);
        if (check) expect(op.expectedVersion).toBe(state.version);
        if (change.expectedVersion !== undefined)
          expect(change.expectedVersion).toBe(state.version);
        expect(change.durable?.fence.lease?.hostId).toBe("H");
        state = { ...state, ...change.patch, version: state.version + 1 };
        return { ok: true };
      },
    } as unknown as Live,
    loadDeck: async () => ({
      ...config,
      status: "lobby_open",
      slides: [
        {
          slideId: "q",
          order: 0,
          type: "mcq",
          content: {
            text: "Pick two",
            options: ["a", "b", "c"],
            multipleAnswers: true,
            correctOptions: [0, 1],
            timerSeconds: 20,
          },
        },
        { slideId: "b", order: 1, type: "info", content: { markdown: "End" } },
      ],
    }),
    reauthorize: async () => true,
    closeResponses: close,
    results: { read: async () => ({ optionCounts: { "0": 1 } }) },
  });
  const send = (command: string, extra: Record<string, unknown> = {}) =>
    service.handle(
      {
        type: "pulse.command",
        quizId: "A",
        requestId: "r",
        idempotencyKey: command,
        command,
        expectedVersion: state.version,
        payload: { connectionId: "C", ownershipId: "O", ...extra },
      },
      host,
      "C",
    );
  return {
    send,
    state: () => state,
    advance: (ms: number) => {
      time += ms;
    },
    close,
  };
}
it("maintains one MCQ deadline across start, pause, resume and close", async () => {
  const h = harness();
  expect((await h.send("quiz.start")).ok).toBe(true);
  const s = h.state();
  expect(
    evaluateAnswerWindow({
      ...s,
      window: s.answerWindow,
      slideId: "q",
      receivedAt: 100010,
    }),
  ).toBe("open");
  expect(s.answerWindow?.questionDeadlineAt).toBe(120000);
  expect(projectSnapshot(person, s).state?.question).toMatchObject({
    multipleAnswers: true,
  });
  expect(projectSnapshot(person, s).state?.question).not.toHaveProperty(
    "correctOptions",
  );
  const event = projectEvent(person, {
    eventId: "evt",
    quizId: "A",
    serverTime: s.serverTime,
    version: 2,
    type: "quiz.presenter_transition",
    audience: "base",
    payload: { status: s.status, question: s.question, activeSlideId: "q" },
  });
  expect(pulseIncrementalEventSchema.safeParse(event).success).toBe(true);
  h.advance(1000);
  expect(isPresenterCommand("quiz.pause")).toBe(true);
  expect((await h.send("quiz.pause")).ok).toBe(true);
  expect(h.state().answerWindow?.paused).toBe(true);
  h.advance(5000);
  expect((await h.send("quiz.resume")).ok).toBe(true);
  expect(h.state().answerWindow?.questionDeadlineAt).toBe(125000);
  expect((await h.send("quiz.close_responses", { scope: "slide" })).ok).toBe(
    true,
  );
  expect(h.close).toHaveBeenCalledOnce();
  expect(projectSnapshot(person, h.state()).state?.responsesOpen).toBe(false);
  expect((await h.send("quiz.reveal", { kind: "results" })).ok).toBe(true);
  expect(h.state().presenterResults?.optionCounts).toEqual({ "0": 1 });
});
it("finalizes before navigation and clears the MCQ window on info slides", async () => {
  const h = harness();
  await h.send("quiz.start");
  expect((await h.send("presenter.navigate", { slideId: "b" })).ok).toBe(true);
  expect(h.close).toHaveBeenCalledOnce();
  expect(h.state().answerWindow).toBeNull();
});
it("projects shuffled order only to hosts", () => {
  const s = { ...harness().state(), presenterLifecycle: { order: ["b", "q"] } };
  const order = projectSnapshot(host, s).state?.slideOrder as string[];
  expect(
    nextSlideId({ activeSlideId: "b", slideOrder: order }, ["q", "b"]),
  ).toBe("q");
  expect(projectSnapshot(person, s).state).not.toHaveProperty("slideOrder");
});
it("retries a refused final write when no final record exists", async () => {
  const scoring = createPulseScoring(
    {
      commitResults: async () => false,
      finalized: async () => false,
    } as unknown as Live,
    () => ({
      ...defaultPulseConfig(),
      slides: [
        {
          slideId: "q",
          order: 0,
          type: "mcq",
          content: {
            text: "Pick",
            options: ["a", "b"],
            correctOptions: [0],
            multipleAnswers: false,
            poll: false,
            points: 100,
            timerSeconds: null,
          },
        },
      ],
    }),
  );
  await expect(
    scoring.scoreFinalResponses({
      quizId: "A",
      slideId: "q",
      responses: [],
      handoffId: "x",
    }),
  ).rejects.toThrow("not finalized");
});
