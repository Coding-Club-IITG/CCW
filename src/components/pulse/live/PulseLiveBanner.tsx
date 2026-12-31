import Button from "@/components/shared/Button";
import InlineNotice from "@/components/shared/InlineNotice";
import type { PulseLiveView } from "@/lib/pulse/live/liveView";

type Props = {
  view: PulseLiveView;
  onRetry: () => void;
  /** Wording for who loses actions while reconnecting. */
  actions?: string;
};

/** Connection, access and pause state, announced to screen readers. */
export default function PulseLiveBanner({
  view,
  onRetry,
  actions = "Live actions",
}: Props) {
  switch (view.sync) {
    case "idle":
    case "connecting":
      return <InlineNotice tone="info">Connecting to the quiz…</InlineNotice>;
    case "reconnecting":
      return (
        <InlineNotice tone="warning">
          Connection lost. Reconnecting… {actions} are disabled until the quiz
          is back in sync.
        </InlineNotice>
      );
    case "access_denied":
      return (
        <InlineNotice tone="error">
          {view.errorMessage ?? "You no longer have access to this quiz."}
        </InlineNotice>
      );
    case "failed":
      return (
        <InlineNotice tone="error">
          {view.errorMessage ?? "Could not connect to the quiz."}{" "}
          <Button size="small" onClick={onRetry}>
            Try again
          </Button>
        </InlineNotice>
      );
  }
  if (view.status === "paused")
    return (
      <InlineNotice tone="warning">
        Paused by the host. The timer is frozen.
      </InlineNotice>
    );
  return null;
}
