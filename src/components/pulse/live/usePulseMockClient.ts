"use client";

import { useStore } from "zustand";

import { canSendPulseCommand } from "@/lib/pulse/realtime/clientStore";
import type { PulseMockConnection } from "@/lib/pulse/live/mockSession";

import type { PulseLiveClient } from "./types";

/** Adapts a mock session connection to the live views' client shape. */
export function usePulseMockClient(
  connection: PulseMockConnection,
): PulseLiveClient {
  const state = useStore(connection.store);
  return {
    state,
    can: (command) => canSendPulseCommand(state, command),
    sendCommand: connection.sendCommand,
    retry: connection.retry,
  };
}
