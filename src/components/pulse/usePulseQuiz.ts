"use client";

import { useCallback, useEffect, useState } from "react";
import { io } from "socket.io-client";
import { useStore } from "zustand";

import {
  canSendPulseCommand,
  createPulseClientStore,
  INITIAL_PULSE_CLIENT_STATE,
  type PulseClientOptions,
} from "@/lib/pulse/realtime/clientStore";

/**
 * Read once on mount. `getAuth` runs before every connection attempt, so it
 * should look up the current credentials rather than close over old ones.
 */
type UsePulseQuizOptions = Omit<PulseClientOptions, "createTransport"> & {
  /** Defaults to the current origin. */
  url?: string;
};

/**
 * Keeps `quizId` synchronized while mounted. Changing `quizId` leaves the old
 * quiz first. Change the component `key` to switch to a different identity.
 */
export function usePulseQuiz(
  quizId: string,
  options: UsePulseQuizOptions = {},
) {
  const [client] = useState(() => {
    const { url, getAuth, presenterView } = options;
    return createPulseClientStore({
      presenterView,
      getAuth,
      // The store owns retries so that each one reauthenticates from scratch.
      createTransport: (auth) => {
        const socketOptions = {
          path: "/api/pulse/socket",
          autoConnect: false,
          forceNew: true,
          reconnection: false,
          withCredentials: true,
          auth,
        };
        return url ? io(url, socketOptions) : io(socketOptions);
      },
    });
  });

  useEffect(() => {
    client.open(quizId);
    return () => client.close();
  }, [client, quizId]);

  const stored = useStore(client.store);
  // The first render after a switch still holds the previous quiz.
  const state = stored.quizId === quizId ? stored : INITIAL_PULSE_CLIENT_STATE;
  const can = useCallback(
    (command: string) => canSendPulseCommand(state, command),
    [state],
  );

  return { state, can, sendCommand: client.sendCommand, retry: client.retry };
}
