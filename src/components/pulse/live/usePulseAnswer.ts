"use client";

import { useEffect, useRef, useState } from "react";

import {
  answerPhase,
  beginAutoRetry,
  beginSubmit,
  EMPTY_ANSWER_STATE,
  receiveAck,
  submitBlocker,
  syncAnswer,
  toggleOption,
  type PulseAnswerAttempt,
  type PulseAnswerState,
} from "@/lib/pulse/live/answerController";
import type {
  PulseLiveResponse,
  PulseLiveView,
} from "@/lib/pulse/live/liveView";
import { newIdempotencyKey } from "@/lib/pulse/realtime/protocol";

import type { PulseLiveClient } from "./types";

/** Wait before retrying an unconfirmed answer on its own. */
const AUTO_RETRY_DELAY_MS = 1_000;

function responseKey(
  slideId: string | null,
  response: PulseLiveResponse | null,
) {
  if (!response) return `${slideId}:`;
  return [
    slideId,
    response.slideId,
    response.revision,
    response.locked,
    response.editable,
    response.selectedOptions.join(","),
  ].join(":");
}

/**
 * The participant's answer to the active question: local draft, sending,
 * unconfirmed (retried with the same key), accepted and locked. Only a press
 * of Submit sends a draft.
 */
export function usePulseAnswer(
  client: Pick<PulseLiveClient, "sendCommand">,
  view: PulseLiveView,
  initial?: PulseAnswerState,
) {
  const { sendCommand } = client;
  const slideId = view.question?.slideId ?? null;
  const response = view.self?.response ?? null;
  const key = responseKey(slideId, response);
  const [answer, setAnswer] = useState(() =>
    syncAnswer(initial ?? EMPTY_ANSWER_STATE, slideId, response),
  );
  const [seenKey, setSeenKey] = useState(key);
  // Follow the server during render, so an old slide's draft never shows.
  if (seenKey !== key) {
    setSeenKey(key);
    setAnswer((current) => syncAnswer(current, slideId, response));
  }
  const current = answer;
  const gate = { connected: view.connected, responsesOpen: view.responsesOpen };
  // The retry timer reads the latest values when it fires.
  const latest = useRef({ answer: current, gate });
  useEffect(() => {
    latest.current = { answer: current, gate };
  });

  async function send(next: PulseAnswerState, attempt: PulseAnswerAttempt) {
    setAnswer(next);
    const ack = await sendCommand(
      "participant.submit",
      attempt.payload,
      attempt.key,
    );
    setAnswer((latest) => receiveAck(latest, attempt, ack));
  }

  const canAutoRetry =
    current.attempt?.phase === "unconfirmed" &&
    gate.connected &&
    gate.responsesOpen;
  const retryToken = canAutoRetry
    ? `${current.attempt?.key}:${current.attempt?.autoRetries}`
    : null;

  useEffect(() => {
    if (!retryToken) return;
    const timer = setTimeout(() => {
      const started = beginAutoRetry(
        latest.current.answer,
        latest.current.gate,
      );
      if (started) void send(started.state, started.attempt);
    }, AUTO_RETRY_DELAY_MS);
    return () => clearTimeout(timer);
    // `send` only uses stable setters and `sendCommand`.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [retryToken, sendCommand]);

  return {
    answer: current,
    phase: answerPhase(current, gate.responsesOpen),
    blocker: submitBlocker(current, gate),
    toggle(option: number) {
      if (!gate.connected || !gate.responsesOpen) return;
      if (current.attempt?.phase === "sending") return;
      if (current.accepted && !current.accepted.editable) return;
      setAnswer(
        toggleOption(current, option, view.question?.multipleAnswers ?? false),
      );
    },
    submit() {
      const started = beginSubmit(current, gate, newIdempotencyKey());
      if (started) void send(started.state, started.attempt);
    },
  };
}
