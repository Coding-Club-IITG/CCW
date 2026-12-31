import { headers } from "next/headers";

import { auth } from "@/lib/auth";
import { webEnv } from "@/lib/env/web";
import type { PulseAppError } from "@/lib/pulse/constants";
import { getDeck } from "@/lib/pulse/deckService";
import {
  summarizePulseDeck,
  type PulseDeckSlideSummary,
} from "@/lib/pulse/live/deckSummary";
import { getHostQuiz, type PulseHostDto } from "@/lib/pulse/quizzes";

export type PulseLiveHostData = {
  quizId: string;
  title: string;
  roomCode: string;
  joinUrl: string;
  viewerId: string;
  hosts: { id: string; label: string }[];
  slides: PulseDeckSlideSummary[];
};

function hostLabel(host: PulseHostDto, role: string) {
  return `${host.email ?? "Host"} (${role})`;
}

/** Loads what the Control Centre and presenter view need, after host checks. */
export async function loadPulseLiveHost(
  quizId: string,
): Promise<
  { ok: true; data: PulseLiveHostData } | { ok: false; error: PulseAppError }
> {
  const requestHeaders = await headers();
  const request = (path: string) =>
    new Request(new URL(path, webEnv.BASE_URL), { headers: requestHeaders });
  const base = `/api/pulse/host/${encodeURIComponent(quizId)}`;

  const [session, quiz, deck] = await Promise.all([
    auth.api.getSession({ headers: requestHeaders }),
    getHostQuiz(request(base), quizId),
    getDeck(request(`${base}/deck`), quizId),
  ]);
  if (!quiz.ok) return quiz;
  if (!deck.ok) return deck;
  if (!session) {
    return {
      ok: false,
      error: { code: "PULSE_NOT_AUTHORIZED", message: "Sign in to continue." },
    };
  }

  const joinUrl = new URL("/pulse", webEnv.BASE_URL);
  joinUrl.searchParams.set("code", quiz.data.roomCode);
  const hosts = [
    { host: quiz.data.owner, role: "owner" },
    ...quiz.data.coHosts.map((host) => ({ host, role: "co-host" })),
  ].flatMap(({ host, role }) =>
    host.userId ? [{ id: host.userId, label: hostLabel(host, role) }] : [],
  );

  return {
    ok: true,
    data: {
      quizId: quiz.data.id,
      title: quiz.data.title,
      roomCode: quiz.data.roomCode,
      joinUrl: joinUrl.href,
      viewerId: session.user.id,
      hosts,
      slides: summarizePulseDeck(deck.data.slides),
    },
  };
}
