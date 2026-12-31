"use client";

import PulsePresenterDisplay from "@/components/pulse/live/PulsePresenterDisplay";
import { usePulseQuiz } from "@/components/pulse/usePulseQuiz";

type Props = {
  quizId: string;
  title: string;
  roomCode: string;
  joinUrl: string;
};

export default function PulsePresenterLiveClient({
  quizId,
  title,
  roomCode,
  joinUrl,
}: Props) {
  const client = usePulseQuiz(quizId, { presenterView: true });
  return (
    <PulsePresenterDisplay
      client={client}
      title={title}
      roomCode={roomCode}
      joinUrl={joinUrl}
    />
  );
}
