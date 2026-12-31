"use client";

import PulseHostControlCentre from "@/components/pulse/live/PulseHostControlCentre";
import PulseParticipantPanel from "@/components/pulse/PulseParticipantPanel";
import { usePulseQuiz } from "@/components/pulse/usePulseQuiz";

import type { PulseLiveHostData } from "../liveHostData";

export default function PulseHostLiveClient(data: PulseLiveHostData) {
  const client = usePulseQuiz(data.quizId);
  return (
    <PulseHostControlCentre
      client={client}
      title={data.title}
      roomCode={data.roomCode}
      joinUrl={data.joinUrl}
      presenterViewHref={`/pulse/host/${encodeURIComponent(data.quizId)}/present`}
      viewerId={data.viewerId}
      hosts={data.hosts}
      slides={data.slides}
      participantPanel={
        <PulseParticipantPanel quizId={data.quizId} apiBase="/api/pulse/host" />
      }
    />
  );
}
