"use client";

import { useEffect, useState } from "react";
import { useRouter, useSearchParams } from "next/navigation";
import Link from "next/link";

import Button from "@/components/shared/Button";
import PulseRegistrationForm from "@/components/pulse/PulseRegistrationForm";
import { ROOM_CODE_LENGTH, normalizeRoomCode } from "@/lib/pulse/constants";
import { readAppResult } from "@/lib/api/result";
import type { PulseRegistrationDto } from "@/lib/pulse/participantRegistration";
import type { PulseRegistrationAnswers } from "@/lib/pulse/registrationSchemas";
import {
  PULSE_ENTRY_MESSAGES,
  type PulseEntryState,
} from "@/lib/pulse/roomLookup";
import type { PulseRoomLookupDto } from "@/app/api/pulse/room/[roomCode]/route";
import styles from "./PulseLanding.module.scss";
import PulseParticipantLiveClient from "./PulseParticipantLiveClient";

/** Entry states where a registered participant follows the live quiz. */
const LIVE_ENTRIES = new Set<PulseEntryState>([
  "waiting",
  "live",
  "paused",
  "interaction_locked",
]);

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
  const [needsSignIn, setNeedsSignIn] = useState(false);
  const [signingIn, setSigningIn] = useState(false);
  const [registering, setRegistering] = useState(false);
  const [registrationErrors, setRegistrationErrors] = useState<
    Record<string, string[]>
  >({});

  useEffect(() => {
    if (!code) {
      if (window.location.hash === "#sign-in-failed")
        setError(
          "Sign-in could not be completed. Enter your room code and try again.",
        );
      return;
    }
    const controller = new AbortController();
    async function fetchRoom() {
      try {
        const res = await fetch(`/api/pulse/room/${code}?join=1`, {
          cache: "no-store",
          signal: controller.signal,
        });
        const result = await readAppResult<PulseRoomLookupDto>(res);
        if (controller.signal.aborted) return;
        if (result.ok) setLookup(result.data);
        else if (result.error.code === "UNAUTHENTICATED") {
          setNeedsSignIn(true);
          const failure = window.location.hash;
          if (failure === "#incorrect-account")
            setError("Please use your IITG Microsoft account.");
          else if (failure === "#sign-in-cancelled")
            setError("Sign-in was cancelled. Try again.");
          else if (failure === "#sign-in-failed")
            setError("Unable to complete sign-in. Please try again.");
        } else setError(result.error.message);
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

  async function handleSignIn() {
    if (!code || signingIn) return;
    setSigningIn(true);
    setError(null);
    try {
      const response = await fetch("/api/auth/pulse-participant/start", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ code }),
      });
      const result = await readAppResult<{ url: string }>(response);
      if (result.ok) {
        window.location.assign(result.data.url);
        return;
      }
      setError(result.error.message);
    } catch {
      setError("Unable to complete sign-in. Please try again.");
    }
    setSigningIn(false);
  }

  async function handleRegister(answers: PulseRegistrationAnswers) {
    if (!code || registering) return;
    setRegistering(true);
    setRegistrationErrors({});
    try {
      const response = await fetch(`/api/pulse/room/${code}/register`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ answers }),
      });
      const result = await readAppResult<PulseRegistrationDto>(response);
      if (result.ok) {
        // Reload the room so the live view gets the quiz to join.
        setAttempt((value) => value + 1);
        setLookup((current) =>
          current
            ? {
                title: current.title,
                roomCode: current.roomCode,
                status: result.data.entry === "live" ? "live" : current.status,
                scheduledAt: current.scheduledAt,
                timezone: current.timezone,
                entry: result.data.entry,
                visibleName: result.data.visibleName,
              }
            : current,
        );
      } else if (result.error.code === "UNAUTHENTICATED") {
        setLookup(null);
        setNeedsSignIn(true);
      } else {
        setRegistrationErrors(
          result.error.code === "VALIDATION_ERROR" && result.error.fields
            ? result.error.fields
            : { _form: [result.error.message] },
        );
      }
    } catch {
      setRegistrationErrors({
        _form: ["Unable to connect. Please check your connection."],
      });
    }
    setRegistering(false);
  }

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
      setNeedsSignIn(false);
      setLoading(true);
      setAttempt((value) => value + 1);
    } else {
      navigate(normalized);
    }
  }

  if (
    lookup &&
    lookup.entry !== "registration" &&
    lookup.quizId &&
    LIVE_ENTRIES.has(lookup.entry)
  ) {
    return (
      <PulseParticipantLiveClient
        quizId={lookup.quizId}
        title={lookup.title}
        visibleName={lookup.visibleName ?? null}
      />
    );
  }

  const isPreLobby = lookup?.entry === "pre_lobby";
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
            <p className={styles.preLobbyStatus}>
              {PULSE_ENTRY_MESSAGES.pre_lobby}
            </p>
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
          <>
            <p className={styles.lead}>
              {lookup
                ? PULSE_ENTRY_MESSAGES[lookup.entry]
                : "Join a quiz using its room code."}
            </p>
            {lookup?.entry !== "registration" && lookup?.visibleName && (
              <p className={styles.hint}>
                You&apos;re registered as <strong>{lookup.visibleName}</strong>
              </p>
            )}
          </>
        )}
      </header>
      {needsSignIn && (
        <div className={styles.section}>
          <p className={styles.hint}>
            Sign in with your IITG account to continue.
          </p>
          <Button
            variant="primary"
            disabled={signingIn}
            onClick={() => void handleSignIn()}
          >
            {signingIn ? "Redirecting…" : "Sign in with Microsoft"}
          </Button>
        </div>
      )}
      {lookup?.entry === "registration" && (
        <section
          className={styles.section}
          aria-labelledby="registration-heading"
        >
          <h2 id="registration-heading" className={styles.label}>
            Registration form
          </h2>
          <p className={styles.hint}>
            Check your answers: registration can&apos;t be edited after you
            submit.
          </p>
          <PulseRegistrationForm
            fields={lookup.registrationFields}
            onSubmit={(answers) => void handleRegister(answers)}
            disabled={registering}
            errors={registrationErrors}
          />
        </section>
      )}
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
                setNeedsSignIn(false);
                setLookup(null);
              }}
              aria-describedby={error ? "room-code-error" : "room-code-hint"}
              disabled={loading || signingIn}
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
          <Button
            variant="primary"
            type="submit"
            disabled={loading || signingIn}
          >
            {loading ? "Loading…" : lookup ? "Refresh room status" : "Join"}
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
