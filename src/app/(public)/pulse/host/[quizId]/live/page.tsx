import type { Metadata } from "next";

import { loadPulseLiveHost } from "../liveHostData";
import PulseLiveHostError from "../PulseLiveHostError";
import PulseHostLiveClient from "./PulseHostLiveClient";

export const metadata: Metadata = {
  title: "Control Centre | Pulse | Coding Club IITG",
  robots: { index: false, follow: false },
};

export default async function PulseControlCentrePage({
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
        callbackURL={`/pulse/host/${encodeURIComponent(quizId)}/live`}
      />
    );
  return <PulseHostLiveClient {...result.data} />;
}
