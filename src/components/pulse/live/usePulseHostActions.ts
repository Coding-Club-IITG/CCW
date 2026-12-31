"use client";

import { useEffect, useState } from "react";

import {
  hostActionCommand,
  hostActionStates,
  isPresenterView,
  nextSlideId,
  type PulseHostAction,
} from "@/lib/pulse/live/hostControls";
import type { PulseLiveView } from "@/lib/pulse/live/liveView";

import type { PulseLiveClient } from "./types";

/** 5.1 leases last 30 s; renew well inside that. */
export const PULSE_PRESENTER_RENEW_MS = 10_000;

/**
 * Runs host actions one at a time. Every action carries the version the host
 * was looking at, so a command based on an old screen is refused rather than
 * applied to a quiz that has moved on.
 */
export function usePulseHostActions(
  client: Pick<PulseLiveClient, "sendCommand">,
  view: PulseLiveView,
  deckOrder: readonly string[],
) {
  const { sendCommand } = client;
  const [pending, setPending] = useState<PulseHostAction | null>(null);
  const [rejection, setRejection] = useState<string | null>(null);
  const [handoffTargetId, setHandoffTargetId] = useState<string | null>(null);
  const next = nextSlideId(view, deckOrder);
  const context = {
    nextSlideId: next,
    activeSlideClosed:
      view.status === "live" && view.question !== null && !view.responsesOpen,
    pending,
    handoffTargetId,
  };
  const states = hostActionStates(view, context);
  const presenting = isPresenterView(view) && view.connected;
  const { connectionId, ownershipId } = view.presenter;

  // Keep the presenter lease alive while this window has control.
  useEffect(() => {
    if (!presenting || !connectionId || !ownershipId) return;
    const timer = setInterval(() => {
      void sendCommand("presenter.renew", { connectionId, ownershipId });
    }, PULSE_PRESENTER_RENEW_MS);
    return () => clearInterval(timer);
  }, [sendCommand, presenting, connectionId, ownershipId]);

  async function run(action: PulseHostAction) {
    if (!states[action].enabled) return;
    const command = hostActionCommand(action, view, context);
    if (!command) return;
    setPending(action);
    setRejection(null);
    const ack = await sendCommand(command.command, command.payload, undefined, {
      expectedVersion: view.version ?? undefined,
    });
    setPending(null);
    if (ack.ok) {
      if (action === "handoff") setHandoffTargetId(null);
      return;
    }
    setRejection(
      ack.error.code === "PULSE_REALTIME_UNAVAILABLE"
        ? "No reply from the server. The screen will show what happened once the quiz is back in sync."
        : ack.error.message,
    );
  }

  return {
    states,
    pending,
    rejection,
    presenting: isPresenterView(view),
    nextSlideId: next,
    handoffTargetId,
    setHandoffTargetId,
    run,
    dismissRejection: () => setRejection(null),
  };
}
