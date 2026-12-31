import { createPulseLiveState } from "@/lib/pulse/realtime/liveState";
import { createPresenterCheckpoint } from "@/lib/pulse/realtime/presenterCheckpoint";
import { createPresenterService } from "@/lib/pulse/realtime/presenterService";
import type { PulseViewer } from "@/lib/pulse/realtime/permissions";

process.once(
  "message",
  async (input: {
    viewer: PulseViewer;
    prefix: string;
    packet: unknown;
    connectionId: string;
    now: number;
    phase: "reserved" | "committed";
  }) => {
    const checkpoint = createPresenterCheckpoint();
    const liveState = createPulseLiveState({
      keyPrefix: input.prefix,
      now: () => input.now,
      requireSnapshot: () => {},
      deliverEvent: (event) => process.send?.({ event }),
      durable: {
        ...checkpoint,
        async commit(intent) {
          if (input.phase === "committed") await checkpoint.commit(intent);
          process.send?.({ [input.phase]: intent.id });
          // The parent kills the worker at the selected boundary, before Redis finalization.
          await new Promise<void>(() => {});
        },
      },
    });
    const presenter = createPresenterService({
      liveState,
      keyPrefix: input.prefix,
      reauthorize: async () => true,
      loadDeck: async () => null,
      now: () => input.now,
    });
    try {
      const ack = await presenter.handle(
        input.packet,
        input.viewer,
        input.connectionId,
      );
      process.send?.({ ack });
    } catch (error) {
      process.send?.({ error: String(error) });
    }
  },
);
