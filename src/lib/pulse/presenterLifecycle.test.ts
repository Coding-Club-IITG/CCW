import { describe, expect, it } from "vitest";
import { defaultPulseConfig } from "./deckSchemas";
import { planPresenterLifecycle } from "./presenterLifecycle";

const deck = {
  ...defaultPulseConfig(),
  slides: [
    {
      slideId: "intro",
      order: 0,
      type: "info",
      content: { markdown: "Welcome" },
    },
    {
      slideId: "question",
      order: 1,
      type: "mcq",
      content: {
        text: "Which one?",
        options: ["One", "Two"],
        correctOptions: [0],
        multipleAnswers: false,
        poll: false,
        points: 100,
        timerSeconds: null,
      },
    },
  ],
};

describe("host-paced lifecycle", () => {
  it("requires a complete deck and rejects illegal transitions", () => {
    expect(
      planPresenterLifecycle({ status: "lobby_open" }, deck, { type: "start" }),
    ).toMatchObject({ status: "live", activeSlideId: "intro" });
    expect(
      planPresenterLifecycle(
        { status: "lobby_open" },
        { ...deck, slides: [] },
        { type: "start" },
      ),
    ).toBeNull();
    expect(
      planPresenterLifecycle({ status: "live" }, deck, { type: "complete" }),
    ).toBeNull();
    expect(
      planPresenterLifecycle({ status: "interaction_locked" }, deck, {
        type: "complete",
      }),
    ).toMatchObject({ status: "completed" });
    expect(
      planPresenterLifecycle({ status: "completed" }, deck, { type: "start" }),
    ).toBeNull();
  });

  it("requires the immediate next slide and gates reveal on closed responses", () => {
    const state = {
      status: "live",
      activeSlideId: "intro",
      order: ["intro", "question"],
      closed: [],
    } as const;
    expect(
      planPresenterLifecycle(state, deck, {
        type: "navigate",
        slideId: "missing",
      }),
    ).toBeNull();
    expect(
      planPresenterLifecycle(state, deck, {
        type: "navigate",
        slideId: "question",
      }),
    ).toMatchObject({ activeSlideId: "question", closed: ["intro"] });
    expect(
      planPresenterLifecycle({ ...state, activeSlideId: "question" }, deck, {
        type: "reveal",
        kind: "ranking",
      }),
    ).toBeNull();
    expect(
      planPresenterLifecycle(
        { ...state, activeSlideId: "question", closed: ["question"] },
        deck,
        { type: "reveal", kind: "ranking" },
      ),
    ).toMatchObject({ reveal: "ranking" });
  });
});
