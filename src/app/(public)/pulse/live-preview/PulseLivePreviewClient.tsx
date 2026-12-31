"use client";

import { usePathname, useRouter, useSearchParams } from "next/navigation";
import { useEffect, useState } from "react";
import { useStore } from "zustand";

import PulseHostControlCentre from "@/components/pulse/live/PulseHostControlCentre";
import PulseParticipantLive from "@/components/pulse/live/PulseParticipantLive";
import PulsePresenterDisplay from "@/components/pulse/live/PulsePresenterDisplay";
import { usePulseMockClient } from "@/components/pulse/live/usePulseMockClient";
import Button from "@/components/shared/Button";
import type { PulseAnswerState } from "@/lib/pulse/live/answerController";
import {
  buildPulseLiveFixture,
  PULSE_LIVE_SCENARIO_LABELS,
  PULSE_LIVE_SCENARIOS,
  type PulseLiveFixture,
  type PulseLiveScenario,
} from "@/lib/pulse/live/fixtures";
import type { PulseDisplayMode } from "@/lib/pulse/live/liveView";
import type { PulseMockConnection } from "@/lib/pulse/live/mockSession";

import styles from "./PulseLivePreview.module.scss";

const VIEWS = [
  "all",
  "host",
  "projector",
  "participant-a",
  "participant-b",
] as const;
type PreviewView = (typeof VIEWS)[number];
const MODES: PulseDisplayMode[] = ["full-prompt", "answer-controller"];
const JOIN_URL = "https://ccw.example.test/pulse?code=PULSE7";
const ROOM = "PULSE7";
const REPLY_DELAY_MS = 350;

function pick<T extends string>(
  value: string | null,
  options: readonly T[],
  fallback: T,
): T {
  return options.includes(value as T) ? (value as T) : fallback;
}

function Payload({
  connection,
  label,
}: {
  connection: PulseMockConnection;
  label: string;
}) {
  const state = useStore(connection.store);
  return (
    <details className={styles.payload}>
      <summary>{label} payload</summary>
      <pre data-testid={`payload-${label.toLowerCase().replace(/\s+/g, "-")}`}>
        {JSON.stringify(state, null, 2)}
      </pre>
    </details>
  );
}

function HostPanel({ fixture }: { fixture: PulseLiveFixture }) {
  const client = usePulseMockClient(fixture.host);
  const { session } = fixture;
  const [removed, setRemoved] = useState<string[]>([]);
  return (
    <PulseHostControlCentre
      client={client}
      title={session.title}
      roomCode={ROOM}
      joinUrl={JOIN_URL}
      presenterViewHref="?view=projector"
      viewerId={session.hosts[0].id}
      hosts={session.hosts.map((host) => ({ id: host.id, label: host.name }))}
      slides={session.slides.map((slide) => ({
        slideId: slide.slideId,
        type: slide.type,
        title: slide.type === "mcq" ? slide.prompt.slice(0, 40) : "Welcome",
      }))}
      participantPanel={
        <section className={styles.mockPanel} aria-label="Participants (mock)">
          <h2 className={styles.mockHeading}>Participants (mock 3.5 panel)</h2>
          <ul className={styles.mockList}>
            {session.participants.map((p) => (
              <li key={p.id}>
                <span>
                  {p.displayName} · {p.email}
                </span>
                <Button
                  size="small"
                  variant="danger"
                  disabled={removed.includes(p.id)}
                  onClick={() => {
                    session.removeParticipant(p.id, true);
                    setRemoved((list) => [...list, p.id]);
                  }}
                >
                  {removed.includes(p.id) ? "Blocked" : "Remove and block"}
                </Button>
              </li>
            ))}
          </ul>
        </section>
      }
    />
  );
}

function ProjectorPanel({ fixture }: { fixture: PulseLiveFixture }) {
  const client = usePulseMockClient(fixture.projector);
  return (
    <PulsePresenterDisplay
      client={client}
      title={fixture.session.title}
      roomCode={ROOM}
      joinUrl={JOIN_URL}
    />
  );
}

function ParticipantPanel({
  connection,
  initialAnswer,
  label,
  name,
}: {
  connection: PulseMockConnection;
  initialAnswer: PulseAnswerState;
  label: string;
  name: string;
}) {
  const client = usePulseMockClient(connection);
  return (
    <>
      <div className={styles.toolbar} aria-label={`${label} network`}>
        <Button
          size="small"
          onClick={connection.drop}
          data-testid={`${label}-drop`}
        >
          Drop connection
        </Button>
        <Button
          size="small"
          onClick={connection.restore}
          data-testid={`${label}-restore`}
        >
          Reconnect
        </Button>
        <Button
          size="small"
          onClick={connection.loseNextReply}
          data-testid={`${label}-lose-reply`}
        >
          Lose next reply
        </Button>
      </div>
      <PulseParticipantLive
        client={client}
        title="Systems Week Quiz"
        visibleName={name}
        initialAnswer={initialAnswer}
      />
    </>
  );
}

export default function PulseLivePreviewClient() {
  const params = useSearchParams();
  const router = useRouter();
  const pathname = usePathname();
  const scenario = pick<PulseLiveScenario>(
    params.get("scenario"),
    PULSE_LIVE_SCENARIOS,
    "lobby",
  );
  const view = pick<PreviewView>(params.get("view"), VIEWS, "all");
  const mode = pick<PulseDisplayMode>(params.get("mode"), MODES, "full-prompt");
  const [fixture, setFixture] = useState<PulseLiveFixture | null>(null);

  useEffect(() => {
    let cancelled = false;
    void buildPulseLiveFixture(scenario, { displayMode: mode }).then(
      (built) => {
        if (cancelled) return;
        built.session.setLatency(REPLY_DELAY_MS);
        setFixture(built);
      },
    );
    return () => {
      cancelled = true;
    };
  }, [scenario, mode]);

  useEffect(() => {
    if (!fixture) return;
    const timer = setInterval(fixture.session.tick, 250);
    return () => clearInterval(timer);
  }, [fixture]);

  function update(key: string, value: string) {
    const next = new URLSearchParams(params.toString());
    next.set(key, value);
    router.replace(`${pathname}?${next.toString()}`);
  }

  const ready = fixture?.scenario === scenario ? fixture : null;
  const [ishaan, meera] = ready?.session.participants ?? [];

  return (
    <div
      className={view === "all" ? styles.page : styles.single}
      data-testid="pulse-live-preview"
      data-ready={ready ? "true" : "false"}
    >
      {view === "all" && (
        <header className={styles.switcher}>
          <p className={styles.kicker}>
            Pulse 5.5 · mock fixtures, no live services
          </p>
          <label>
            Scenario{" "}
            <select
              value={scenario}
              onChange={(event) => update("scenario", event.target.value)}
              data-testid="scenario-select"
            >
              {PULSE_LIVE_SCENARIOS.map((name) => (
                <option key={name} value={name}>
                  {PULSE_LIVE_SCENARIO_LABELS[name]}
                </option>
              ))}
            </select>
          </label>
          <label>
            Participant mode{" "}
            <select
              value={mode}
              onChange={(event) => update("mode", event.target.value)}
            >
              {MODES.map((name) => (
                <option key={name} value={name}>
                  {name}
                </option>
              ))}
            </select>
          </label>
        </header>
      )}

      {ready && (
        <div
          key={`${scenario}:${mode}`}
          className={view === "all" ? styles.grid : undefined}
        >
          {(view === "all" || view === "host") && (
            <section className={styles.hostFrame} aria-label="Host window">
              <HostPanel fixture={ready} />
              {view === "all" && (
                <Payload connection={ready.host} label="Host" />
              )}
            </section>
          )}
          {(view === "all" || view === "projector") && (
            <section
              className={view === "all" ? styles.projectorFrame : undefined}
              aria-label="Projector window"
            >
              <ProjectorPanel fixture={ready} />
              {view === "all" && (
                <Payload connection={ready.projector} label="Projector" />
              )}
            </section>
          )}
          {(view === "all" || view === "participant-a") && (
            <section
              className={view === "all" ? styles.phoneFrame : undefined}
              aria-label="Participant A"
            >
              <ParticipantPanel
                connection={ready.participantA}
                initialAnswer={ready.answers.participantA}
                label="participant-a"
                name={ishaan.displayName}
              />
              {view === "all" && (
                <Payload
                  connection={ready.participantA}
                  label="Participant A"
                />
              )}
            </section>
          )}
          {(view === "all" || view === "participant-b") && (
            <section
              className={view === "all" ? styles.phoneFrame : undefined}
              aria-label="Participant B"
            >
              <ParticipantPanel
                connection={ready.participantB}
                initialAnswer={ready.answers.participantB}
                label="participant-b"
                name={meera.displayName}
              />
              {view === "all" && (
                <Payload
                  connection={ready.participantB}
                  label="Participant B"
                />
              )}
            </section>
          )}
        </div>
      )}
    </div>
  );
}
