import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";

import {
  buildPulseLiveFixture,
  PULSE_LIVE_SCENARIOS,
  type PulseLiveFixture,
} from "@/lib/pulse/live/fixtures";
import type { PulseMockConnection } from "@/lib/pulse/live/mockSession";
import { canSendPulseCommand } from "@/lib/pulse/realtime/clientStore";

import PulseHostControlCentre from "./PulseHostControlCentre";
import PulseParticipantLive from "./PulseParticipantLive";
import PulsePresenterDisplay from "./PulsePresenterDisplay";
import type { PulseLiveClient } from "./types";

const PRIVATE = [
  "ishaan.private@example.test",
  "meera.private@example.test",
  "SECRET-ROLL",
  "asha.host@example.test",
];

function clientFor(connection: PulseMockConnection): PulseLiveClient {
  const state = connection.store.getState();
  return {
    state,
    can: (command) => canSendPulseCommand(state, command),
    sendCommand: connection.sendCommand,
    retry: connection.retry,
  };
}

function host(fixture: PulseLiveFixture, connection = fixture.host) {
  return renderToStaticMarkup(
    createElement(PulseHostControlCentre, {
      client: clientFor(connection),
      title: "Systems Week Quiz",
      roomCode: "PULSE7",
      joinUrl: "https://ccw.example.test/pulse?code=PULSE7",
      presenterViewHref: "/present",
      viewerId: connection === fixture.host ? "host-asha" : "host-ravi",
      hosts: [
        { id: "host-asha", label: "Asha" },
        { id: "host-ravi", label: "Ravi" },
      ],
      slides: fixture.session.slides.map((slide) => ({
        slideId: slide.slideId,
        type: slide.type,
        title: slide.slideId,
      })),
    }),
  );
}

function projector(fixture: PulseLiveFixture) {
  return renderToStaticMarkup(
    createElement(PulsePresenterDisplay, {
      client: clientFor(fixture.projector),
      title: "Systems Week Quiz",
      roomCode: "PULSE7",
      joinUrl: "https://ccw.example.test/pulse?code=PULSE7",
    }),
  );
}

function participant(fixture: PulseLiveFixture, which: "A" | "B" = "A") {
  const connection =
    which === "A" ? fixture.participantA : fixture.participantB;
  return renderToStaticMarkup(
    createElement(PulseParticipantLive, {
      client: clientFor(connection),
      title: "Systems Week Quiz",
      initialAnswer:
        which === "A"
          ? fixture.answers.participantA
          : fixture.answers.participantB,
    }),
  );
}

/** Whether the rendered button with this label is disabled. */
function buttonDisabled(html: string, label: string): boolean {
  const match = new RegExp(`<button[^>]*>${label}</button>`).exec(html);
  if (!match) throw new Error(`No ${label} button`);
  return /\sdisabled=""/.test(match[0]);
}

describe("Pulse live views", () => {
  it("shows room details and the participant count before start", async () => {
    const fixture = await buildPulseLiveFixture("lobby");
    const display = projector(fixture);
    expect(display).toContain("PULSE7");
    expect(display).toContain("2 joined");
    expect(display).toContain("Scan to join room PULSE7");
    expect(participant(fixture)).toContain(
      "Waiting for the host to start the quiz.",
    );
    const control = host(fixture);
    expect(buttonDisabled(control, "Start quiz")).toBe(false);
    expect(buttonDisabled(control, "Pause")).toBe(true);
  });

  it("renders the live question with countdowns and options for every role", async () => {
    const fixture = await buildPulseLiveFixture("live-question");
    for (const html of [
      host(fixture),
      projector(fixture),
      participant(fixture),
    ]) {
      expect(html).toContain("Which cache write policy");
      expect(html).toContain('role="timer"');
    }
    const phone = participant(fixture);
    expect(phone).toContain('type="radio"');
    expect(phone).toContain("Choose an answer, then submit it.");
    // Meera has a local selection that was never sent.
    const meera = participant(fixture, "B");
    expect(meera).toContain('data-testid="unsent-answer"');
    expect(meera).toContain("Not sent yet.");
  });

  it("shows the answer to hosts but never to the projector or participants before reveal", async () => {
    const fixture = await buildPulseLiveFixture("live-question");
    expect(host(fixture)).toContain(">Answer<");
    expect(projector(fixture)).not.toContain(">Answer<");
    expect(projector(fixture)).not.toContain(">Correct<");
    expect(participant(fixture)).not.toContain(">Correct<");
  });

  it("distinguishes pending, accepted, paused and locked answers", async () => {
    const pending = participant(
      await buildPulseLiveFixture("pending-submission"),
    );
    expect(pending).toContain('data-phase="sending"');
    expect(pending).toContain("Sending…");
    expect(pending).toMatch(/<fieldset[^>]*disabled=""/);

    const accepted = participant(await buildPulseLiveFixture("accepted"));
    expect(accepted).toContain('data-phase="editable"');
    expect(accepted).toContain('data-testid="saved-answer"');

    const paused = await buildPulseLiveFixture("paused");
    expect(participant(paused)).toContain(
      "Paused by the host. The timer is frozen.",
    );
    expect(projector(paused)).toContain(">Paused<");
    expect(buttonDisabled(host(paused), "Resume")).toBe(false);

    const locked = await buildPulseLiveFixture("locked");
    expect(participant(locked)).toContain(
      "Responses are closed. Your answer: B.",
    );
    expect(participant(locked, "B")).toContain(
      "Responses are closed. Your selection was not sent.",
    );
    expect(participant(locked)).not.toContain("Submit answer");
  });

  it("shows revealed answers, charts and the final leaderboard", async () => {
    const revealed = await buildPulseLiveFixture("revealed");
    expect(projector(revealed)).toContain("1 response");
    expect(projector(revealed)).toContain(">Correct<");
    expect(participant(revealed)).toContain("Correct!");
    expect(participant(revealed, "B")).toContain(
      "You didn&#x27;t answer this one.",
    );

    const completed = await buildPulseLiveFixture("completed");
    expect(projector(completed)).toContain("Thanks for playing");
    expect(participant(completed)).toContain("100 pts · #1");
  });

  it("shows a reconnecting state and disables live actions", async () => {
    const fixture = await buildPulseLiveFixture("reconnecting");
    const phone = participant(fixture);
    expect(phone).toContain("Reconnecting…");
    expect(phone).toMatch(/<fieldset[^>]*disabled=""/);
    fixture.host.drop();
    const control = host(fixture);
    expect(control).toContain(
      "Controls are disabled until the quiz is back in sync.",
    );
    expect(buttonDisabled(control, "Pause")).toBe(true);
  });

  it("supports the answer-controller display mode", async () => {
    const fixture = await buildPulseLiveFixture("live-question", {
      displayMode: "answer-controller",
    });
    const phone = participant(fixture);
    expect(phone).toContain("Look at the main screen for the question");
    // The option text is still there for screen readers.
    expect(phone).toContain("Write-through");
    expect(phone).not.toContain("Which cache write policy");
  });

  it("shows a co-host who cannot act while another host presents", async () => {
    const fixture = await buildPulseLiveFixture("live-question");
    const control = host(fixture, fixture.cohost);
    expect(control).toContain("Asha has control");
    expect(buttonDisabled(control, "Claim control")).toBe(true);
    expect(buttonDisabled(control, "Pause")).toBe(true);
  });

  it.each(PULSE_LIVE_SCENARIOS)(
    "keeps private fields off the projector and participant screens (%s)",
    async (scenario) => {
      const fixture = await buildPulseLiveFixture(scenario);
      for (const html of [
        projector(fixture),
        participant(fixture),
        participant(fixture, "B"),
      ])
        for (const secret of PRIVATE) expect(html).not.toContain(secret);
    },
  );
});
