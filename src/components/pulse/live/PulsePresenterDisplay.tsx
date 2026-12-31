"use client";

import { QRCodeSVG } from "qrcode.react";

import PulseMarkdownRenderer from "@/components/pulse/editor/PulseMarkdownRenderer";
import Button from "@/components/shared/Button";
import { readPulseLiveView } from "@/lib/pulse/live/liveView";

import PulseCountdown from "./PulseCountdown";
import PulseLeaderboard from "./PulseLeaderboard";
import styles from "./PulsePresenterDisplay.module.scss";
import PulseResultsChart from "./PulseResultsChart";
import PulseSlideOptions from "./PulseSlideOptions";
import type { PulseLiveClient } from "./types";

type Props = {
  client: Pick<PulseLiveClient, "state" | "retry">;
  title: string;
  roomCode: string;
  joinUrl: string;
};

/**
 * Screen 7: the projector display. It renders only what the presenter-view
 * payload carries, so private controls, emails, registration data and
 * unrevealed answers are never on screen or in the page.
 */
export default function PulsePresenterDisplay({
  client,
  title,
  roomCode,
  joinUrl,
}: Props) {
  const view = readPulseLiveView(client.state);
  const lobby =
    view.status === "lobby_open" ||
    (!view.activeSlideId && view.status !== "completed");
  const finished = view.status === "completed";

  let body;
  if (view.sync === "access_denied" || view.sync === "failed") {
    body = (
      <div className={styles.centre}>
        <p className={styles.notice}>
          {view.errorMessage ?? "The display lost access to this quiz."}
        </p>
        {view.sync === "failed" && (
          <Button onClick={client.retry}>Try again</Button>
        )}
      </div>
    );
  } else if (!view.status) {
    body = <p className={styles.notice}>Connecting…</p>;
  } else if (finished) {
    body = (
      <div className={styles.centre}>
        <h2 className={styles.headline}>Thanks for playing</h2>
        {view.rankings && (
          <PulseLeaderboard rankings={view.rankings} podium limit={10} />
        )}
      </div>
    );
  } else if (lobby) {
    body = (
      <div className={styles.lobby}>
        <div className={styles.joinText}>
          <p className={styles.kicker}>Join at</p>
          <p className={styles.joinUrl}>{joinUrl}</p>
          <p className={styles.kicker}>Room code</p>
          <p
            className={styles.roomCode}
            aria-label={`Room code ${roomCode.split("").join(" ")}`}
          >
            {roomCode}
          </p>
          <p className={styles.count} data-testid="presenter-participant-count">
            {view.participantCount ?? 0} joined
          </p>
        </div>
        <QRCodeSVG
          className={styles.qr}
          value={joinUrl}
          size={320}
          level="M"
          marginSize={2}
          title={`Scan to join room ${roomCode}`}
        />
      </div>
    );
  } else if (view.question) {
    body = (
      <div className={styles.question}>
        <div className={styles.questionHeader}>
          <h2 className={styles.prompt}>{view.question.prompt}</h2>
          <PulseCountdown
            timer={view.timer}
            slideId={view.activeSlideId}
            offsetMs={view.clockOffsetMs}
            size="large"
          />
        </div>
        {view.revealedCounts ? (
          <PulseResultsChart
            question={view.question}
            counts={view.revealedCounts}
            showCorrect={view.question.answerRevealed}
          />
        ) : (
          <PulseSlideOptions question={view.question} size="large" />
        )}
        {!view.responsesOpen &&
          !view.question.answerRevealed &&
          view.status !== "paused" && (
            <p className={styles.closed}>Responses are closed</p>
          )}
        {view.rankings && (
          <PulseLeaderboard rankings={view.rankings} limit={5} />
        )}
      </div>
    );
  } else if (view.infoMarkdown) {
    body = (
      <div className={styles.info}>
        <PulseMarkdownRenderer content={view.infoMarkdown} />
        <PulseCountdown
          timer={view.timer}
          slideId={view.activeSlideId}
          offsetMs={view.clockOffsetMs}
        />
      </div>
    );
  } else if (view.rankings) {
    body = <PulseLeaderboard rankings={view.rankings} podium />;
  } else {
    body = <p className={styles.notice}>Waiting for the host…</p>;
  }

  return (
    <main className={styles.stage} data-testid="pulse-presenter-display">
      <header className={styles.bar}>
        <span className={styles.title}>{title}</span>
        <span className={styles.barMeta}>
          {!lobby && `Room ${roomCode} · ${view.participantCount ?? 0} joined`}
        </span>
      </header>
      <div className={styles.body}>{body}</div>
      {view.status === "paused" && (
        <div className={styles.pausedBanner} role="status">
          Paused
        </div>
      )}
      {view.sync === "reconnecting" && (
        <div className={styles.reconnecting} role="status">
          Reconnecting…
        </div>
      )}
    </main>
  );
}
