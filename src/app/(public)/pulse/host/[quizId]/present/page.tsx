import type { Metadata } from "next";

import { loadPulseLiveHost } from "../liveHostData";
import PulseLiveHostError from "../PulseLiveHostError";
import PulsePresenterLiveClient from "./PulsePresenterLiveClient";

export const metadata: Metadata = {
  title: "Presenter View | Pulse | Coding Club IITG",
  robots: { index: false, follow: false },
};

export default async function PulsePresenterViewPage({
  params,
}: {
  params: Promise<{ quizId: string }>;
}) {
  const { quizId } = await params;
  const result = await loadPulseLiveHost(quizId);
  if (!result.ok)
    return (
      <PulseLiveHostError
        error={result.error}
        callbackURL={`/pulse/host/${encodeURIComponent(quizId)}/present`}
      />
    );
  const { title, roomCode, joinUrl } = result.data;
  // Only public room details cross to the client; the display's state comes
  // from the presenter-view projection.
  return (
    <PulsePresenterLiveClient
      quizId={result.data.quizId}
      title={title}
      roomCode={roomCode}
      joinUrl={joinUrl}
    />
  );
}
