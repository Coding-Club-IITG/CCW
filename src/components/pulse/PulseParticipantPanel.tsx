"use client";

import { useCallback, useEffect, useState } from "react";

import Button from "@/components/shared/Button";
import InlineNotice from "@/components/shared/InlineNotice";
import Modal from "@/components/shared/Modal";
import Pagination from "@/components/shared/Pagination";
import { ListSkeletonContent } from "@/components/shared/skeletons/ListSkeleton";
import { useConfirm } from "@/components/shared/useConfirm";
import { readAppResult } from "@/lib/api/result";
import { pulseErrorMessage, type PulseAppError } from "@/lib/pulse/constants";
import type {
  PulseParticipantAction,
  PulseParticipantDisplayState,
  PulseParticipantResponsesDto,
  PulseParticipantSummaryDto,
} from "@/lib/pulse/participants";

import styles from "./PulseParticipantPanel.module.scss";

export interface PulseParticipantPanelProps {
  quizId: string;
  apiBase: "/api/pulse/host" | "/api/admin/pulse";
}

type ParticipantListResponse = {
  items: PulseParticipantSummaryDto[];
  pagination: {
    page: number;
    limit: number;
    total: number;
    totalPages: number;
    hasNext: boolean;
    hasPrev: boolean;
  };
};

const STATE_LABELS: Record<PulseParticipantDisplayState, string> = {
  registered: "Registered",
  pending: "Pending",
  removed: "Removed",
  blocked: "Blocked",
};

function formatParticipantError(error: PulseAppError): string {
  if (error.code === "NOT_FOUND") return error.message;
  return pulseErrorMessage(error);
}

function formatAnswer(value: unknown): string {
  if (value === null || value === undefined) return "—";
  if (typeof value === "boolean") return value ? "Yes" : "No";
  if (typeof value === "string") return value;
  if (typeof value === "number") return String(value);
  if (Array.isArray(value))
    return value.length > 0 ? value.map(formatAnswer).join(", ") : "—";
  return JSON.stringify(value);
}

export default function PulseParticipantPanel({
  quizId,
  apiBase,
}: PulseParticipantPanelProps) {
  const [participants, setParticipants] = useState<
    PulseParticipantSummaryDto[]
  >([]);
  const [page, setPage] = useState(1);
  const [totalPages, setTotalPages] = useState(1);
  const [loading, setLoading] = useState(true);
  const [busyId, setBusyId] = useState<string | null>(null);
  const [error, setError] = useState<PulseAppError | null>(null);
  const [successMsg, setSuccessMsg] = useState("");

  const [viewing, setViewing] = useState<PulseParticipantSummaryDto | null>(
    null,
  );
  const [responses, setResponses] =
    useState<PulseParticipantResponsesDto | null>(null);
  const [responsesLoading, setResponsesLoading] = useState(false);
  const [responsesError, setResponsesError] = useState<PulseAppError | null>(
    null,
  );

  const { confirm, confirmDialog } = useConfirm();
  const baseUrl = `${apiBase}/${encodeURIComponent(quizId)}/participants`;

  const fetchParticipants = useCallback(
    async (currentPage: number) => {
      setLoading(true);
      setError(null);
      try {
        const res = await fetch(`${baseUrl}?page=${currentPage}&limit=20`, {
          cache: "no-store",
        });
        const result = await readAppResult<ParticipantListResponse>(res);
        if (!result.ok) {
          setError(result.error);
          setParticipants([]);
          setTotalPages(1);
          return;
        }
        setParticipants(result.data.items);
        setTotalPages(result.data.pagination.totalPages || 1);
      } catch {
        setError({
          code: "INTERNAL_ERROR",
          message: "Failed to load participants. Please check your connection.",
        });
        setParticipants([]);
        setTotalPages(1);
      } finally {
        setLoading(false);
      }
    },
    [baseUrl],
  );

  useEffect(() => {
    void fetchParticipants(page);
  }, [fetchParticipants, page]);

  async function handleAction(
    participant: PulseParticipantSummaryDto,
    action: PulseParticipantAction,
  ) {
    const prompt =
      action === "remove"
        ? {
            title: "Remove participant?",
            description: `${participant.label} will lose access to this quiz and can register again while registration is open.`,
            confirmLabel: "Remove",
            variant: "danger" as const,
          }
        : action === "block"
          ? {
              title: "Block participant?",
              description: `${participant.label} will lose access and will not be able to rejoin until unblocked.`,
              confirmLabel: "Block",
              variant: "danger" as const,
            }
          : {
              title: "Unblock participant?",
              description: `${participant.label} will be allowed to rejoin this quiz.`,
              confirmLabel: "Unblock",
              variant: "primary" as const,
            };

    if (!(await confirm(prompt))) return;

    setBusyId(participant.id);
    setError(null);
    setSuccessMsg("");
    try {
      const res = await fetch(
        `${baseUrl}/${encodeURIComponent(participant.id)}`,
        {
          method: "PATCH",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ action }),
          cache: "no-store",
        },
      );
      const result = await readAppResult<PulseParticipantSummaryDto>(res);
      if (!result.ok) {
        setError(result.error);
        return;
      }
      setSuccessMsg(
        action === "remove"
          ? `Removed "${result.data.label}".`
          : action === "block"
            ? `Blocked "${result.data.label}".`
            : `Unblocked "${result.data.label}".`,
      );
      await fetchParticipants(page);
    } catch {
      setError({
        code: "INTERNAL_ERROR",
        message: "Failed to update participant. Please check your connection.",
      });
    } finally {
      setBusyId(null);
    }
  }

  async function openResponses(participant: PulseParticipantSummaryDto) {
    setViewing(participant);
    setResponses(null);
    setResponsesError(null);
    setResponsesLoading(true);
    try {
      const res = await fetch(
        `${baseUrl}/${encodeURIComponent(participant.id)}`,
        { cache: "no-store" },
      );
      const result = await readAppResult<PulseParticipantResponsesDto>(res);
      if (!result.ok) {
        setResponsesError(result.error);
        return;
      }
      setResponses(result.data);
    } catch {
      setResponsesError({
        code: "INTERNAL_ERROR",
        message:
          "Failed to load registration answers. Please check your connection.",
      });
    } finally {
      setResponsesLoading(false);
    }
  }

  return (
    <section className={styles.panel} aria-labelledby="participants-heading">
      <div className={styles.header}>
        <div className={styles.headingBlock}>
          <h3 id="participants-heading" className={styles.title}>
            Participants
          </h3>
          <p className={styles.subtitle}>
            Review registered participants, inspect registration answers, and
            manage access.
          </p>
        </div>
        <Button
          variant="secondary"
          size="small"
          disabled={loading || busyId !== null}
          onClick={() => void fetchParticipants(page)}
        >
          {loading ? "Refreshing…" : "Refresh"}
        </Button>
      </div>

      {error && (
        <InlineNotice tone="error">
          {formatParticipantError(error)}
        </InlineNotice>
      )}

      {successMsg && <InlineNotice tone="success">{successMsg}</InlineNotice>}

      {loading ? (
        <ListSkeletonContent rows={4} label="participants" />
      ) : participants.length === 0 ? (
        <p className={styles.emptyText}>No participants have joined yet.</p>
      ) : (
        <>
          <div className={styles.list}>
            {participants.map((participant) => {
              const isBusy = busyId === participant.id;
              return (
                <div key={participant.id} className={styles.item}>
                  <div className={styles.itemInfo}>
                    <span className={styles.label}>{participant.label}</span>
                    <span
                      className={`${styles.badge} ${styles[participant.displayState]}`}
                    >
                      {STATE_LABELS[participant.displayState]}
                    </span>
                  </div>

                  <div className={styles.actions}>
                    <Button
                      variant="ghost"
                      size="small"
                      disabled={busyId !== null}
                      onClick={() => void openResponses(participant)}
                    >
                      View answers
                    </Button>
                    {!participant.removed && (
                      <Button
                        variant="secondary"
                        size="small"
                        disabled={isBusy || busyId !== null}
                        onClick={() => void handleAction(participant, "remove")}
                      >
                        {isBusy ? "Updating…" : "Remove"}
                      </Button>
                    )}
                    {participant.blocked ? (
                      <Button
                        variant="primary"
                        size="small"
                        disabled={isBusy || busyId !== null}
                        onClick={() =>
                          void handleAction(participant, "unblock")
                        }
                      >
                        {isBusy ? "Updating…" : "Unblock"}
                      </Button>
                    ) : (
                      <Button
                        variant="danger"
                        size="small"
                        disabled={isBusy || busyId !== null}
                        onClick={() => void handleAction(participant, "block")}
                      >
                        {isBusy ? "Updating…" : "Block"}
                      </Button>
                    )}
                  </div>
                </div>
              );
            })}
          </div>

          {totalPages > 1 && (
            <div className={styles.paginationWrap}>
              <Pagination
                page={page}
                totalPages={totalPages}
                onPageChange={setPage}
              />
            </div>
          )}
        </>
      )}

      {viewing && (
        <Modal
          kicker="Registration answers"
          title={viewing.label}
          description={`Status: ${STATE_LABELS[viewing.displayState]}`}
          onClose={() => {
            setViewing(null);
            setResponses(null);
            setResponsesError(null);
          }}
          maxWidth={560}
          footer={
            <Button
              variant="secondary"
              onClick={() => {
                setViewing(null);
                setResponses(null);
                setResponsesError(null);
              }}
            >
              Close
            </Button>
          }
        >
          {responsesLoading ? (
            <ListSkeletonContent rows={3} label="registration answers" />
          ) : responsesError ? (
            <InlineNotice tone="error">
              {formatParticipantError(responsesError)}
            </InlineNotice>
          ) : !responses ||
            (responses.fields.length === 0 &&
              responses.extraResponses.length === 0) ? (
            <p className={styles.emptyText}>
              No registration answers recorded for this participant.
            </p>
          ) : (
            <>
              {responses.fields.length > 0 && (
                <dl className={styles.responseList}>
                  {responses.fields.map((field) => (
                    <div key={field.fieldId} style={{ display: "contents" }}>
                      <dt>{field.label}</dt>
                      <dd>{formatAnswer(field.answer)}</dd>
                    </div>
                  ))}
                </dl>
              )}
              {responses.extraResponses.length > 0 && (
                <div className={styles.extraSection}>
                  <h4 className={styles.extraHeading}>Additional responses</h4>
                  <dl className={styles.responseList}>
                    {responses.extraResponses.map((entry) => (
                      <div key={entry.key} style={{ display: "contents" }}>
                        <dt>{entry.key}</dt>
                        <dd>{formatAnswer(entry.answer)}</dd>
                      </div>
                    ))}
                  </dl>
                </div>
              )}
            </>
          )}
        </Modal>
      )}

      {confirmDialog}
    </section>
  );
}
