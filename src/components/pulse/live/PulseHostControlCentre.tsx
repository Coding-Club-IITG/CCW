"use client";

import { QRCodeSVG } from "qrcode.react";
import { useState, type ReactNode } from "react";

import PulseMarkdownRenderer from "@/components/pulse/editor/PulseMarkdownRenderer";
import Button from "@/components/shared/Button";
import ConfirmDialog from "@/components/shared/ConfirmDialog";
import InlineNotice from "@/components/shared/InlineNotice";
import { PULSE_STATUS_LABELS } from "@/lib/pulse/constants";
import {
  PULSE_HOST_ACTION_LABELS,
  type PulseHostAction,
} from "@/lib/pulse/live/hostControls";
import { readPulseLiveView } from "@/lib/pulse/live/liveView";

import PulseCountdown from "./PulseCountdown";
import styles from "./PulseHostControlCentre.module.scss";
import PulseLeaderboard from "./PulseLeaderboard";
import PulseLiveBanner from "./PulseLiveBanner";
import PulseResultsChart from "./PulseResultsChart";
import PulseSlideOptions from "./PulseSlideOptions";
import type {
  PulseLiveClient,
  PulseLiveDeckSlide,
  PulseLiveHost,
} from "./types";
import { usePulseHostActions } from "./usePulseHostActions";

type Props = {
  client: PulseLiveClient;
  title: string;
  roomCode: string;
  joinUrl: string;
  /** Opens the projector-safe display. */
  presenterViewHref: string;
  /** This host's actor ID. */
  viewerId: string;
  hosts: PulseLiveHost[];
  slides: PulseLiveDeckSlide[];
  /** Participant removal and blocking (3.5). */
  participantPanel?: ReactNode;
};

const FLOW: PulseHostAction[] = [
  "start",
  "pause",
  "resume",
  "close_responses",
  "next",
  "reveal_answer",
  "reveal_results",
  "reveal_ranking",
  "lock_interaction",
  "complete",
];

/** Screen 6: the host's private control surface. */
export default function PulseHostControlCentre({
  client,
  title,
  roomCode,
  joinUrl,
  presenterViewHref,
  viewerId,
  hosts,
  slides,
  participantPanel,
}: Props) {
  const view = readPulseLiveView(client.state);
  const deckOrder = slides.map((slide) => slide.slideId);
  const actions = usePulseHostActions(client, view, deckOrder);
  const [confirmEnd, setConfirmEnd] = useState(false);

  const hostName = (id: string | null) =>
    id === viewerId
      ? "You"
      : (hosts.find((host) => host.id === id)?.label ?? "Another host");
  const presenterId = view.presenter.activePresenterId;
  const handoffTargets = hosts.filter((host) => host.id !== viewerId);
  const position = view.activeSlideId
    ? (view.slideOrder ?? deckOrder).indexOf(view.activeSlideId)
    : -1;
  const activeSlide = slides.find(
    (slide) => slide.slideId === view.activeSlideId,
  );
  const hint = !actions.presenting
    ? presenterId
      ? `${hostName(presenterId)} has control. You can watch, and claim control if they release it.`
      : "Claim control to run the quiz."
    : null;

  function button(action: PulseHostAction) {
    const state = actions.states[action];
    // Show Pause or Resume, not both.
    if (action === "pause" && view.status === "paused") return null;
    if (action === "resume" && view.status !== "paused") return null;
    return (
      <Button
        key={action}
        variant={
          action === "complete"
            ? "danger"
            : state.enabled
              ? "primary"
              : "secondary"
        }
        disabled={!state.enabled}
        title={state.reason ?? undefined}
        aria-busy={actions.pending === action}
        onClick={() =>
          action === "complete" ? setConfirmEnd(true) : void actions.run(action)
        }
      >
        {actions.pending === action
          ? `${PULSE_HOST_ACTION_LABELS[action]}…`
          : PULSE_HOST_ACTION_LABELS[action]}
      </Button>
    );
  }

  return (
    <main className={styles.page} data-testid="pulse-host-control-centre">
      <header className={styles.header}>
        <div>
          <p className={styles.kicker}>Pulse Control Centre</p>
          <h1 className={styles.title}>{title}</h1>
        </div>
        <div className={styles.badges}>
          <span className={styles.statusBadge} data-testid="host-status">
            {view.status
              ? (PULSE_STATUS_LABELS[
                  view.status as keyof typeof PULSE_STATUS_LABELS
                ] ?? view.status)
              : "Connecting"}
          </span>
          <span className={styles.roleBadge}>
            {actions.presenting ? "Presenting" : "Co-host view"}
          </span>
        </div>
      </header>

      <PulseLiveBanner view={view} onRetry={client.retry} actions="Controls" />
      {actions.rejection && (
        <InlineNotice tone="error">
          {actions.rejection}{" "}
          <Button
            size="small"
            variant="ghost"
            onClick={actions.dismissRejection}
          >
            Dismiss
          </Button>
        </InlineNotice>
      )}

      <div className={styles.grid}>
        <section className={styles.panel} aria-labelledby="room-heading">
          <h2 id="room-heading" className={styles.panelHeading}>
            Room
          </h2>
          <p
            className={styles.roomCode}
            aria-label={`Room code ${roomCode.split("").join(" ")}`}
          >
            {roomCode}
          </p>
          <a className={styles.joinLink} href={joinUrl}>
            {joinUrl}
          </a>
          <QRCodeSVG
            className={styles.qr}
            value={joinUrl}
            size={160}
            level="M"
            marginSize={2}
            title={`Scan to join room ${roomCode}`}
          />
          <dl className={styles.facts}>
            <dt>Participants</dt>
            <dd data-testid="host-participant-count">
              {view.participantCount ?? "—"}
            </dd>
            <dt>Version</dt>
            <dd>{view.version ?? "—"}</dd>
          </dl>
          <a
            className={styles.presenterLink}
            href={presenterViewHref}
            target="_blank"
            rel="noopener"
          >
            Open presenter view
          </a>
        </section>

        <section className={styles.panel} aria-labelledby="control-heading">
          <h2 id="control-heading" className={styles.panelHeading}>
            Control
          </h2>
          <p className={styles.presenterLine} data-testid="host-presenter">
            {presenterId
              ? `${hostName(presenterId)} ${presenterId === viewerId ? "have" : "has"} control`
              : "Nobody has control"}
          </p>
          <div className={styles.row}>
            {!actions.presenting ? (
              <Button
                variant="primary"
                disabled={!actions.states.claim.enabled}
                title={actions.states.claim.reason ?? undefined}
                onClick={() => void actions.run("claim")}
              >
                {actions.pending === "claim" ? "Claiming…" : "Claim control"}
              </Button>
            ) : (
              <Button
                disabled={!actions.states.release.enabled}
                onClick={() => void actions.run("release")}
              >
                Release control
              </Button>
            )}
          </div>
          {actions.presenting && handoffTargets.length > 0 && (
            <div className={styles.handoff}>
              <label htmlFor="handoff-target" className={styles.label}>
                Hand off to
              </label>
              <div className={styles.row}>
                <select
                  id="handoff-target"
                  className={styles.select}
                  value={actions.handoffTargetId ?? ""}
                  onChange={(event) =>
                    actions.setHandoffTargetId(event.target.value || null)
                  }
                >
                  <option value="">Choose a host</option>
                  {handoffTargets.map((host) => (
                    <option key={host.id} value={host.id}>
                      {host.label}
                    </option>
                  ))}
                </select>
                <Button
                  disabled={!actions.states.handoff.enabled}
                  title={actions.states.handoff.reason ?? undefined}
                  onClick={() => void actions.run("handoff")}
                >
                  Hand off
                </Button>
              </div>
            </div>
          )}
          {hint && <p className={styles.hint}>{hint}</p>}
        </section>

        <section
          className={`${styles.panel} ${styles.stage}`}
          aria-labelledby="stage-heading"
        >
          <div className={styles.stageHeader}>
            <h2 id="stage-heading" className={styles.panelHeading}>
              {position >= 0
                ? `Slide ${position + 1} of ${(view.slideOrder ?? deckOrder).length}`
                : view.status === "lobby_open"
                  ? "Lobby"
                  : "Stage"}
              {activeSlide ? ` · ${activeSlide.title}` : ""}
            </h2>
            <PulseCountdown
              timer={view.timer}
              slideId={view.activeSlideId}
              offsetMs={view.clockOffsetMs}
            />
          </div>

          {view.question ? (
            <>
              <p className={styles.prompt}>{view.question.prompt}</p>
              <p className={styles.meta}>
                {view.question.multipleAnswers
                  ? "Multiple answers"
                  : "Single answer"}{" "}
                · {view.responsesOpen ? "Responses open" : "Responses closed"}
              </p>
              <PulseSlideOptions
                question={view.question}
                counts={view.liveCounts}
              />
            </>
          ) : view.infoMarkdown ? (
            <PulseMarkdownRenderer content={view.infoMarkdown} />
          ) : (
            <p className={styles.hint}>
              {view.status === "lobby_open"
                ? "Participants are joining. Start when you're ready."
                : "No slide is showing."}
            </p>
          )}

          <div
            className={styles.toolbar}
            role="toolbar"
            aria-label="Quiz controls"
          >
            {FLOW.map(button)}
          </div>
          <p className={styles.srOnly} aria-live="polite">
            {actions.pending
              ? `${PULSE_HOST_ACTION_LABELS[actions.pending]} in progress.`
              : ""}
          </p>

          {view.question && view.revealedCounts && (
            <PulseResultsChart
              question={view.question}
              counts={view.revealedCounts}
              showCorrect
            />
          )}
          {view.rankings && <PulseLeaderboard rankings={view.rankings} />}
        </section>
      </div>

      {participantPanel}

      {confirmEnd && (
        <ConfirmDialog
          title="End this quiz?"
          description="Participants will see their final results, and the quiz can't be restarted."
          confirmLabel="End quiz"
          busyLabel="Ending…"
          variant="danger"
          busy={actions.pending === "complete"}
          onCancel={() => setConfirmEnd(false)}
          onConfirm={() => {
            setConfirmEnd(false);
            void actions.run("complete");
          }}
        />
      )}
    </main>
  );
}
