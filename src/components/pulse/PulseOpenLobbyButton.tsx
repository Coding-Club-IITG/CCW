"use client";

import { useState } from "react";
import { useRouter } from "next/navigation";

import Button from "@/components/shared/Button";
import InlineNotice from "@/components/shared/InlineNotice";
import { readAppResult } from "@/lib/api/result";
import { pulseErrorMessage } from "@/lib/pulse/constants";

interface PulseOpenLobbyButtonProps {
  quizId: string;
  status: string;
  accessRole: string;
  onSuccess?: () => void;
}

const EDITABLE_STATUSES = ["draft", "scheduled"] as const;

export default function PulseOpenLobbyButton({
  quizId,
  status,
  accessRole,
  onSuccess,
}: PulseOpenLobbyButtonProps) {
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [success, setSuccess] = useState(false);
  const router = useRouter();

  const canOpenLobby =
    EDITABLE_STATUSES.includes(status as (typeof EDITABLE_STATUSES)[number]) &&
    accessRole !== "admin";

  if (!canOpenLobby) return null;

  const handleOpenLobby = async () => {
    if (
      !confirm(
        "Open the lobby? This will lock the deck and all configuration permanently.",
      )
    )
      return;
    setLoading(true);
    setError(null);
    try {
      const res = await fetch(
        `/api/pulse/host/${encodeURIComponent(quizId)}/lobby`,
        {
          method: "POST",
          cache: "no-store",
        },
      );
      const result = await readAppResult(res);
      if (!result.ok) {
        setError(pulseErrorMessage(result.error));
        return;
      }
      setSuccess(true);
      setTimeout(() => {
        onSuccess?.();
        router.refresh();
      }, 1500);
    } catch {
      setError("Failed to connect to the server.");
    } finally {
      setLoading(false);
    }
  };

  return (
    <div className="pulse-open-lobby">
      {success ? (
        <InlineNotice tone="success">
          Lobby opened successfully. The deck and configuration are now locked.
        </InlineNotice>
      ) : (
        <>
          {error && <InlineNotice tone="error">{error}</InlineNotice>}
          <Button
            variant="primary"
            onClick={handleOpenLobby}
            disabled={loading}
            aria-disabled={loading}
            className="pulse-open-lobby-btn"
          >
            {loading ? "Opening…" : "Open Lobby"}
          </Button>
        </>
      )}
    </div>
  );
}
