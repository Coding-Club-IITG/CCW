import type { PulseClientState } from "@/lib/pulse/realtime/clientStore";
import type { PulseAck } from "@/lib/pulse/realtime/protocol";

/**
 * What the live views need from a quiz connection. `usePulseQuiz` returns
 * this for the real socket; the preview uses a mock session with the same shape.
 */
export type PulseLiveClient = {
  state: PulseClientState;
  can: (command: string) => boolean;
  sendCommand: (
    command: string,
    payload: Record<string, unknown>,
    idempotencyKey?: string,
    options?: { expectedVersion?: number },
  ) => Promise<PulseAck>;
  retry: () => void;
};

/** A host who can receive control, for the hand-off list. */
export type PulseLiveHost = { id: string; label: string };

/** A deck slide as the Control Centre lists it. */
export type PulseLiveDeckSlide = {
  slideId: string;
  type: "info" | "mcq" | "qa";
  title: string;
};
