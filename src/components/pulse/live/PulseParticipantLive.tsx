"use client";

import Link from "next/link";

import PulseMarkdownRenderer from "@/components/pulse/editor/PulseMarkdownRenderer";
import Button from "@/components/shared/Button";
import {
  samePulseOptions,
  shownSelection,
  type PulseAnswerPhase,
  type PulseAnswerState,
} from "@/lib/pulse/live/answerController";
import { hasExpiredLocally } from "@/lib/pulse/live/countdown";
import { optionLabel, readPulseLiveView } from "@/lib/pulse/live/liveView";

import PulseCountdown from "./PulseCountdown";
import PulseLeaderboard from "./PulseLeaderboard";
import PulseLiveBanner from "./PulseLiveBanner";
import styles from "./PulseParticipantLive.module.scss";
import PulseResultsChart from "./PulseResultsChart";
import type { PulseLiveClient } from "./types";
import { useNow } from "./useNow";
import { usePulseAnswer } from "./usePulseAnswer";

type Props = {
  client: Pick<PulseLiveClient, "state" | "sendCommand" | "retry">;
  title: string;
  /** Label from registration, until the snapshot carries one. */
  visibleName?: string | null;
  /** Starting answer state, for fixtures. */
  initialAnswer?: PulseAnswerState;
};

function letters(options: readonly number[]): string {
  return options.map(optionLabel).join(", ");
}

function statusText(
  phase: PulseAnswerPhase,
  answer: PulseAnswerState,
  blocker: string | null,
): string {
  const saved = answer.accepted
    ? letters(answer.accepted.selectedOptions)
    : null;
  switch (phase) {
    case "idle":
      return "Choose an answer, then submit it.";
    case "draft":
      return saved
        ? `Not sent yet. Your saved answer is still ${saved}.`
        : "Not sent yet. Submit to record your answer.";
    case "sending":
      return "Sending your answer…";
    case "unconfirmed":
      // `PULSE_QUIZ_PAUSED` is added to the shared codes by 5.3.
      return (answer.attempt?.error?.code as string | undefined) ===
        "PULSE_QUIZ_PAUSED"
        ? "The quiz is paused. Your answer will be sent again when it resumes."
        : "Not confirmed yet. Retrying with the same answer…";
    case "rejected":
      return answer.rejection?.message ?? "Your answer was not recorded.";
    case "editable":
      return `Saved: ${saved}. You can change it until responses close.`;
    case "accepted":
      return `Saved: ${saved}.`;
    case "locked":
      if (saved) return `Responses are closed. Your answer: ${saved}.`;
      return answer.draft
        ? "Responses are closed. Your selection was not sent."
        : (blocker ?? "Responses are closed.");
  }
}

/** Screen 8: the participant's phone view, following the shared slide. */
export default function PulseParticipantLive({
  client,
  title,
  visibleName,
  initialAnswer,
}: Props) {
  const serverView = readPulseLiveView(client.state);
  // Close answering when the countdown hits zero here, not only when the
  // server's closed update arrives.
  const now = useNow(
    serverView.responsesOpen &&
      serverView.timer !== null &&
      !serverView.timer.paused,
  );
  const view =
    serverView.responsesOpen &&
    hasExpiredLocally(
      serverView.timer,
      serverView.activeSlideId,
      now,
      serverView.clockOffsetMs,
    )
      ? { ...serverView, responsesOpen: false }
      : serverView;
  const { answer, phase, blocker, toggle, submit } = usePulseAnswer(
    client,
    view,
    initialAnswer,
  );
  const question = view.question;
  const controller = view.displayMode === "answer-controller";
  const selection = shownSelection(answer);
  const name = view.self?.displayName ?? visibleName ?? null;
  const myRank =
    view.rankings?.find((entry) => entry.displayName === name) ?? null;
  const locked =
    phase === "locked" ||
    (answer.accepted !== null && !answer.accepted.editable);
  const disabled =
    !view.connected || !view.responsesOpen || phase === "sending" || locked;
  const draftDiffers =
    answer.draft !== null &&
    (!answer.accepted ||
      !samePulseOptions(answer.draft, answer.accepted.selectedOptions));

  let body;
  if (view.sync === "access_denied") {
    body = (
      <Link className={styles.homeLink} href="/pulse">
        Back to Pulse
      </Link>
    );
  } else if (!view.status) {
    body = null;
  } else if (view.status === "completed") {
    body = (
      <section className={styles.section} aria-labelledby="final-heading">
        <h2 id="final-heading" className={styles.heading}>
          Quiz complete
        </h2>
        {view.self?.score != null && (
          <p className={styles.big}>
            {view.self.score} pts{myRank ? ` · #${myRank.rank}` : ""}
          </p>
        )}
        {view.rankings && (
          <PulseLeaderboard rankings={view.rankings} highlight={name} />
        )}
      </section>
    );
  } else if (view.status === "lobby_open" || !view.activeSlideId) {
    body = (
      <section className={styles.section}>
        <h2 className={styles.heading}>You&apos;re in</h2>
        <p className={styles.muted}>Waiting for the host to start the quiz.</p>
        {view.participantCount !== null && (
          <p className={styles.muted}>{view.participantCount} joined</p>
        )}
      </section>
    );
  } else if (question) {
    const correct = question.correctOptions;
    const mine = answer.accepted?.selectedOptions ?? null;
    const verdict =
      correct && mine
        ? samePulseOptions(correct, mine)
          ? "Correct!"
          : "Not quite."
        : correct
          ? "You didn't answer this one."
          : null;
    const submitLabel =
      phase === "unconfirmed"
        ? "Retry"
        : answer.accepted
          ? "Update answer"
          : "Submit answer";

    body = (
      <section className={styles.section} aria-labelledby="question-heading">
        <PulseCountdown
          timer={view.timer}
          slideId={view.activeSlideId}
          offsetMs={view.clockOffsetMs}
        />
        <form
          className={styles.form}
          onSubmit={(event) => {
            event.preventDefault();
            submit();
          }}
        >
          <fieldset
            className={styles.fieldset}
            disabled={disabled}
            aria-describedby="answer-status"
          >
            <legend
              id="question-heading"
              className={controller ? styles.controllerLegend : styles.prompt}
            >
              {controller
                ? "Look at the main screen for the question"
                : question.prompt}
            </legend>
            {question.multipleAnswers && (
              <p className={styles.muted}>Choose all that apply.</p>
            )}
            <div
              className={controller ? styles.controllerGrid : styles.options}
            >
              {question.options.map((option, index) => {
                const checked = selection.includes(index);
                const saved = mine?.includes(index) ?? false;
                const isCorrect = correct?.includes(index) ?? false;
                return (
                  <label
                    key={index}
                    className={`${styles.option} ${checked ? styles.checked : ""} ${isCorrect ? styles.correct : ""}`}
                  >
                    <input
                      className={styles.input}
                      type={question.multipleAnswers ? "checkbox" : "radio"}
                      name={`answer-${question.slideId}`}
                      value={index}
                      checked={checked}
                      onChange={() => toggle(index)}
                    />
                    <span
                      className={styles.letter}
                      aria-hidden={controller ? undefined : "true"}
                    >
                      {optionLabel(index)}
                    </span>
                    {controller ? (
                      <span className={styles.srOnly}>{option}</span>
                    ) : (
                      <span className={styles.optionText}>{option}</span>
                    )}
                    {saved && <span className={styles.tag}>Saved</span>}
                    {isCorrect && (
                      <span className={styles.correctTag}>Correct</span>
                    )}
                  </label>
                );
              })}
            </div>
          </fieldset>

          <div className={styles.answerSummary}>
            {answer.accepted && (
              <p data-testid="saved-answer">
                <span className={styles.summaryLabel}>Saved answer</span>{" "}
                {letters(answer.accepted.selectedOptions)}
              </p>
            )}
            {draftDiffers && (
              <p data-testid="unsent-answer">
                <span className={styles.summaryLabel}>Not sent</span>{" "}
                {letters(answer.draft ?? [])}
              </p>
            )}
          </div>

          <p
            id="answer-status"
            className={`${styles.status} ${styles[phase]}`}
            role={phase === "rejected" ? "alert" : "status"}
            data-testid="answer-status"
            data-phase={phase}
          >
            {statusText(phase, answer, blocker)}
          </p>

          {!locked && view.responsesOpen && (
            <Button
              type="submit"
              variant="primary"
              disabled={blocker !== null && phase !== "unconfirmed"}
              aria-busy={phase === "sending"}
            >
              {phase === "sending" ? "Sending…" : submitLabel}
            </Button>
          )}
        </form>

        {verdict && <p className={styles.verdict}>{verdict}</p>}
        {view.revealedCounts && (
          <PulseResultsChart
            question={question}
            counts={view.revealedCounts}
            showCorrect={question.answerRevealed}
          />
        )}
        {view.rankings && (
          <PulseLeaderboard
            rankings={view.rankings}
            highlight={name}
            limit={5}
          />
        )}
      </section>
    );
  } else if (view.infoMarkdown) {
    body = controller ? (
      <section className={styles.section}>
        <p className={styles.muted}>Look at the main screen.</p>
      </section>
    ) : (
      <section className={styles.section}>
        <PulseMarkdownRenderer content={view.infoMarkdown} />
      </section>
    );
  } else {
    body = (
      <section className={styles.section}>
        <p className={styles.muted}>Waiting for the next slide…</p>
        {view.rankings && (
          <PulseLeaderboard
            rankings={view.rankings}
            highlight={name}
            limit={5}
          />
        )}
      </section>
    );
  }

  return (
    <main className={styles.page} data-testid="pulse-participant-live">
      <header className={styles.header}>
        <p className={styles.kicker}>{title}</p>
        {name && (
          <p className={styles.identity}>
            You&apos;re <strong>{name}</strong>
            {view.self?.score !== null &&
            view.self?.score !== undefined &&
            view.status !== "lobby_open"
              ? ` · ${view.self.score} pts`
              : ""}
          </p>
        )}
      </header>
      <PulseLiveBanner view={view} onRetry={client.retry} actions="Answers" />
      {body}
    </main>
  );
}
