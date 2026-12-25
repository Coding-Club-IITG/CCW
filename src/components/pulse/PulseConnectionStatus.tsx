import Button from "@/components/shared/Button";
import InlineNotice from "@/components/shared/InlineNotice";
import type { PulseClientState } from "@/lib/pulse/realtime/clientStore";

const NOTICES = {
  idle: { tone: "info", text: "Not connected" },
  connecting: { tone: "info", text: "Connecting..." },
  synchronized: { tone: "success", text: "Connected" },
  reconnecting: { tone: "warning", text: "Connection lost. Reconnecting..." },
  access_denied: { tone: "error", text: "Access denied" },
  failed: { tone: "error", text: "Could not connect" },
} as const;

type Props = {
  state: Pick<PulseClientState, "status" | "error">;
  onRetry: () => void;
};

export default function PulseConnectionStatus({ state, onRetry }: Props) {
  const { tone, text } = NOTICES[state.status];
  return (
    <InlineNotice tone={tone}>
      {state.error ? `${text}: ${state.error.message}` : text}{" "}
      {tone === "error" && (
        <Button size="small" onClick={onRetry}>
          Try again
        </Button>
      )}
    </InlineNotice>
  );
}
