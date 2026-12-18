"use client";

import { useEffect, useState } from "react";
import { useRouter } from "next/navigation";
import Link from "next/link";

import Button from "@/components/shared/Button";
import {
  ROOM_CODE_LENGTH,
  PULSE_STATUS_LABELS,
  type PulseQuizStatus,
} from "@/lib/pulse/constants";
import { normalizeRoomCode } from "@/lib/pulse/roomCode";
import { readAppResult } from "@/lib/api/result";
import type { PulseRoomLookupDto } from "@/app/api/pulse/room/[roomCode]/route";
import styles from "./PulseLanding.module.scss";

export type PulseLandingClientProps = {
  searchParams: Promise<{ code?: string }>;
};

export default function PulseLandingClient({
  searchParams,
}: PulseLandingClientProps) {
  const router = useRouter();
  const [roomCode, setRoomCode] = useState("");
  const [lookup, setLookup] = useState<PulseRoomLookupDto | null>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);

  // Fetch room info when searchParams change
  useEffect(() => {
    const fetchRoom = async () => {
      const params = await searchParams;
      const code = params.code?.trim();
      if (!code) {
        setLookup(null);
        return;
      }
      const normalized = normalizeRoomCode(code);
      if (!normalized) {
        setError("Invalid room code format.");
        setLookup(null);
        return;
      }
      setRoomCode(normalized);
      setLoading(true);
      setError(null);
      try {
        const res = await fetch(
          `/api/pulse/room/${encodeURIComponent(normalized)}`,
          { cache: "no-store" },
        );
        const result = await readAppResult<PulseRoomLookupDto>(res);
        if (!result.ok) {
          setError(result.error.message);
          setLookup(null);
        } else {
          setLookup(result.data);
        }
      } catch {
        setError("Failed to connect to the server.");
        setLookup(null);
      } finally {
        setLoading(false);
      }
    };
    void fetchRoom();
  }, [searchParams]);

  const handleSubmit = (event: React.FormEvent) => {
    event.preventDefault();
    const normalized = normalizeRoomCode(roomCode);
    if (!normalized) {
      setError("Invalid room code format.");
      return;
    }
    // Navigate to the same page with the code as a query param
    router.push(`/pulse?code=${encodeURIComponent(normalized)}`);
  };

  const handleInputChange = (event: React.ChangeEvent<HTMLInputElement>) => {
    const value = event.target.value.replace(/[\s-]/g, "").toUpperCase();
    setRoomCode(value);
    setError(null);
  };

  // Pre-lobby state
  if (lookup) {
    const statusLabel =
      PULSE_STATUS_LABELS[lookup.status as PulseQuizStatus] ?? lookup.status;
    const isPreLobby =
      lookup.status === "draft" || lookup.status === "scheduled";
    const scheduledAt = lookup.scheduledAt
      ? new Date(lookup.scheduledAt)
      : null;

    return (
      <main className={styles.card}>
        <header className={styles.header}>
          <p className={styles.kicker}>Pulse</p>
          <h1 className={styles.title}>{lookup.title}</h1>
          {isPreLobby && (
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
              <p className={styles.preLobbyRoomCode}>
                Room code: <strong>{lookup.roomCode}</strong>
              </p>
            </div>
          )}
          {!isPreLobby && (
            <p className={styles.lead}>
              Status: <strong>{statusLabel}</strong>
            </p>
          )}
        </header>

        <section className={styles.section} aria-labelledby="join-heading">
          <h2 id="join-heading" className="sr-only">
            Room Details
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
                placeholder="6-LETTER CODE"
                maxLength={ROOM_CODE_LENGTH}
                autoComplete="off"
                spellCheck="false"
                value={roomCode}
                onChange={handleInputChange}
                aria-describedby={error ? "room-code-error" : "room-code-hint"}
                disabled={loading}
              />
            </div>
            {error && (
              <p id="room-code-error" className={styles.error}>
                {error}
              </p>
            )}
            {!error && (
              <p id="room-code-hint" className={styles.hint}>
                Enter a room code to view quiz details.
              </p>
            )}
            <Button
              variant="primary"
              type="submit"
              disabled={loading}
              aria-disabled={loading}
            >
              {loading ? "Loading…" : "View Room"}
            </Button>
          </form>
        </section>

        <div className={styles.divider} aria-hidden="true">
          <span>or</span>
        </div>

        <section className={styles.hostAction} aria-labelledby="host-heading">
          <h2 id="host-heading" className="sr-only">
            Host Room
          </h2>
          <Link href="/pulse/host" className={styles.hostLink}>
            Host Room
          </Link>
        </section>
      </main>
    );
  }

  // Default landing state (no room code)
  return (
    <main className={styles.card}>
      <header className={styles.header}>
        <p className={styles.kicker}>Pulse</p>
        <h1 className={styles.title}>Interactive Quizzes</h1>
        <p className={styles.lead}>
          Join an ongoing session or host a quiz for your audience.
        </p>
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
              placeholder="6-LETTER CODE"
              maxLength={ROOM_CODE_LENGTH}
              autoComplete="off"
              spellCheck="false"
              value={roomCode}
              onChange={handleInputChange}
              aria-describedby={error ? "room-code-error" : "room-code-hint"}
            />
          </div>
          {error && (
            <p id="room-code-error" className={styles.error}>
              {error}
            </p>
          )}
          {!error && (
            <p id="room-code-hint" className={styles.hint}>
              Enter a room code to view quiz details.
            </p>
          )}
          <Button
            variant="primary"
            type="submit"
            disabled={loading}
            aria-disabled={loading}
          >
            {loading ? "Loading…" : "View Room"}
          </Button>
        </form>
      </section>

      <div className={styles.divider} aria-hidden="true">
        <span>or</span>
      </div>

      <section className={styles.hostAction} aria-labelledby="host-heading">
        <h2 id="host-heading" className="sr-only">
          Host Room
        </h2>
        <Link href="/pulse/host" className={styles.hostLink}>
          Host Room
        </Link>
      </section>
    </main>
  );
}
