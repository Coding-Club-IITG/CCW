"use client";

import { useEffect, useState } from "react";
import { useRouter, useSearchParams } from "next/navigation";
import Link from "next/link";

import Button from "@/components/shared/Button";
import {
  ROOM_CODE_LENGTH,
  PULSE_STATUS_LABELS,
  normalizeRoomCode,
} from "@/lib/pulse/constants";
import { readAppResult } from "@/lib/api/result";
import type { PulseRoomLookupDto } from "@/app/api/pulse/room/[roomCode]/route";
import styles from "./PulseLanding.module.scss";

export default function PulseLandingClient() {
  const router = useRouter();
  const params = useSearchParams();
  const codes = params.getAll("code");
  const code = normalizeRoomCode(codes.length === 1 ? codes[0] : null);
  const invalidLink = codes.length > 0 && !code;

  return (
    <JoinRoom
      key={code ?? (invalidLink ? "invalid" : "empty")}
      code={code}
      invalidLink={invalidLink}
      navigate={(value) => router.push(`/pulse?code=${value}`)}
    />
  );
}

function JoinRoom({
  code,
  invalidLink,
  navigate,
}: {
  code: string | null;
  invalidLink: boolean;
  navigate: (code: string) => void;
}) {
  const [roomCode, setRoomCode] = useState(code ?? "");
  const [lookup, setLookup] = useState<PulseRoomLookupDto | null>(null);
  const [loading, setLoading] = useState(!!code);
  const [error, setError] = useState<string | null>(
    invalidLink ? "Invalid room code" : null,
  );
  const [attempt, setAttempt] = useState(0);

  useEffect(() => {
    if (!code) return;
    const controller = new AbortController();
    async function fetchRoom() {
      try {
        const res = await fetch(`/api/pulse/room/${code}`, {
          cache: "no-store",
          signal: controller.signal,
        });
        const result = await readAppResult<PulseRoomLookupDto>(res);
        if (controller.signal.aborted) return;
        if (result.ok) setLookup(result.data);
        else setError(result.error.message);
      } catch {
        if (!controller.signal.aborted)
          setError("Unable to connect. Please check your connection.");
      } finally {
        if (!controller.signal.aborted) setLoading(false);
      }
    }
    void fetchRoom();
    return () => controller.abort();
  }, [code, attempt]);

  function handleSubmit(event: React.FormEvent) {
    event.preventDefault();
    if (loading) return;
    const normalized = normalizeRoomCode(roomCode);
    if (!normalized) {
      setError(roomCode ? "Invalid room code" : "Please enter a room code.");
      return;
    }
    if (normalized === code) {
      setError(null);
      setLookup(null);
      setLoading(true);
      setAttempt((value) => value + 1);
    } else {
      navigate(normalized);
    }
  }

  const isPreLobby =
    lookup?.status === "draft" || lookup?.status === "scheduled";
  const scheduledAt = lookup?.scheduledAt ? new Date(lookup.scheduledAt) : null;

  return (
    <main className={styles.card}>
      <header className={styles.header} aria-live="polite">
        <p className={styles.kicker}>Pulse</p>
        <h1 className={styles.title}>
          {lookup?.title ?? "Interactive Quizzes"}
        </h1>
        {lookup && isPreLobby ? (
          <div className={styles.preLobby}>
            <p className={styles.preLobbyStatus}>Registration opens soon</p>
            {scheduledAt && (
              <p className={styles.preLobbyTime}>
                Scheduled for{" "}
                {scheduledAt.toLocaleString("en-IN", {
                  dateStyle: "full",
                  timeStyle: "short",
                  timeZone: lookup.timezone,
                })}
              </p>
            )}
          </div>
        ) : (
          <p className={styles.lead}>
            {lookup
              ? (PULSE_STATUS_LABELS[lookup.status] ?? lookup.status)
              : "Join a quiz using its room code."}
          </p>
        )}
      </header>
      <section className={styles.section} aria-labelledby="join-heading">
        <h2 id="join-heading" className="sr-only">
          Join Room
        </h2>
        <form className={styles.joinForm} onSubmit={handleSubmit}>
          <div className={styles.inputGroup}>
            <label htmlFor="room-code-input" className={styles.label}>
              Room Code
            </label>
            <input
              id="room-code-input"
              type="text"
              className={styles.input}
              placeholder={`${ROOM_CODE_LENGTH}-CHARACTER CODE`}
              autoComplete="off"
              autoCapitalize="characters"
              spellCheck={false}
              value={roomCode}
              onChange={(event) => {
                setRoomCode(
                  event.target.value.replace(/[\s-]/g, "").toUpperCase(),
                );
                setError(null);
              }}
              aria-describedby={error ? "room-code-error" : "room-code-hint"}
              disabled={loading}
            />
          </div>
          {error ? (
            <p id="room-code-error" className={styles.error} role="alert">
              {error}
            </p>
          ) : (
            <p id="room-code-hint" className={styles.hint}>
              Enter the room code shared by your host.
            </p>
          )}
          <Button variant="primary" type="submit" disabled={loading}>
            {loading ? "Loading…" : "Join"}
          </Button>
        </form>
      </section>
      <div className={styles.divider} aria-hidden="true">
        <span>or</span>
      </div>
      <section className={styles.hostAction}>
        <Link href="/pulse/host" className={styles.hostLink}>
          Host Room
        </Link>
      </section>
    </main>
  );
}
