"use client";

import PulseParticipantLive from "@/components/pulse/live/PulseParticipantLive";
import { usePulseQuiz } from "@/components/pulse/usePulseQuiz";

type Props = { quizId: string; title: string; visibleName: string | null };

/** Screen 8 on the real socket. Leaving the page closes the subscription. */
export default function PulseParticipantLiveClient({
  quizId,
  title,
  visibleName,
}: Props) {
  const client = usePulseQuiz(quizId);
  return (
    <PulseParticipantLive
      client={client}
      title={title}
      visibleName={visibleName}
    />
  );
}
