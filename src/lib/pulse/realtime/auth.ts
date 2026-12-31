import { createHmac, timingSafeEqual } from "node:crypto";
import { z } from "zod";

import { isHead } from "@/lib/access/roles";
import type { AuthSession } from "@/lib/auth";
import { providerForEmail } from "@/lib/authPolicy";
import { dbConnect } from "@/lib/mongodb";
import { linkHostAssignmentsForUser } from "@/lib/pulse/hostAssignments";
import { getPulseParticipantCookieIdentity } from "@/lib/pulse/participantAuth";
import {
  pulseIdSchema,
  makePulseRealtimeError,
  type PulseRealtimeError,
} from "@/lib/pulse/realtime/protocol";
import type { PulseViewer } from "@/lib/pulse/realtime/permissions";
import { PULSE_ACCESS_ENDED_MESSAGE } from "@/lib/pulse/roomLookup";
import PulseParticipant from "@/models/PulseParticipant";
import PulseQuiz from "@/models/PulseQuiz";

/* ---------- Verified socket identity (attached server-side, never from client claims) ---------- */

export type PulseSocketIdentity =
  | {
      kind: "user";
      userId: string;
      email: string;
      authProvider: string;
      access: string;
      displayName?: string;
    }
  | {
      kind: "participant";
      iitgUserId: string;
      email: string;
      displayName?: string;
    }
  | {
      kind: "guest";
      quizId: string;
      participantId: string;
      displayName?: string;
    };

export const GUEST_RECOVERY_DEFAULT_TTL_SECONDS = 8 * 60 * 60;

const guestTokenPayloadSchema = z.strictObject({
  v: z.literal(1),
  kind: z.literal("guest"),
  quizId: pulseIdSchema,
  participantId: pulseIdSchema,
  iat: z.number().int().positive(),
  exp: z.number().int().positive(),
});

function signPayload(encodedPayload: string, secret: string): Buffer {
  return createHmac("sha256", secret).update(encodedPayload).digest();
}

/** Issues a signed, quiz-bound guest recovery credential. */
export function createGuestRecoveryToken(input: {
  quizId: string;
  participantId: string;
  secret: string;
  ttlSeconds?: number;
  nowMs?: number;
}): string {
  const nowSec = Math.floor((input.nowMs ?? Date.now()) / 1000);
  const ttl = input.ttlSeconds ?? GUEST_RECOVERY_DEFAULT_TTL_SECONDS;
  const payload = guestTokenPayloadSchema.parse({
    v: 1,
    kind: "guest",
    quizId: input.quizId,
    participantId: input.participantId,
    iat: nowSec,
    exp: nowSec + ttl,
  });
  const encoded = Buffer.from(JSON.stringify(payload), "utf8").toString(
    "base64url",
  );
  const signature = signPayload(encoded, input.secret).toString("base64url");
  return `${encoded}.${signature}`;
}

export type GuestTokenVerification =
  | { ok: true; quizId: string; participantId: string; exp: number }
  | { ok: false; error: PulseRealtimeError };

/**
 * Verifies a guest recovery credential against its signature, expiry, and target quizId.
 * Rejects tampered, expired, or cross-quiz tokens.
 */
export function verifyGuestRecoveryToken(
  token: unknown,
  options: { expectedQuizId: string; secret: string; nowMs?: number },
): GuestTokenVerification {
  if (typeof token !== "string" || !token.includes(".")) {
    return {
      ok: false,
      error: makePulseRealtimeError(
        "PULSE_NOT_AUTHORIZED",
        "Invalid guest credential.",
      ),
    };
  }
  const parts = token.split(".");
  if (parts.length !== 2 || !parts[0] || !parts[1]) {
    return {
      ok: false,
      error: makePulseRealtimeError(
        "PULSE_NOT_AUTHORIZED",
        "Invalid guest credential.",
      ),
    };
  }
  const [encoded, suppliedSig] = parts;
  const expectedSig = signPayload(encoded, options.secret);
  let actualSig: Buffer;
  try {
    actualSig = Buffer.from(suppliedSig, "base64url");
  } catch {
    return {
      ok: false,
      error: makePulseRealtimeError(
        "PULSE_NOT_AUTHORIZED",
        "Invalid guest credential.",
      ),
    };
  }
  if (
    expectedSig.length !== actualSig.length ||
    !timingSafeEqual(expectedSig, actualSig)
  ) {
    return {
      ok: false,
      error: makePulseRealtimeError(
        "PULSE_NOT_AUTHORIZED",
        "Invalid guest credential.",
      ),
    };
  }

  let parsedRaw: unknown;
  try {
    parsedRaw = JSON.parse(Buffer.from(encoded, "base64url").toString("utf8"));
  } catch {
    return {
      ok: false,
      error: makePulseRealtimeError(
        "PULSE_NOT_AUTHORIZED",
        "Invalid guest credential.",
      ),
    };
  }

  const parsed = guestTokenPayloadSchema.safeParse(parsedRaw);
  if (!parsed.success) {
    return {
      ok: false,
      error: makePulseRealtimeError(
        "PULSE_NOT_AUTHORIZED",
        "Invalid guest credential.",
      ),
    };
  }

  const nowSec = Math.floor((options.nowMs ?? Date.now()) / 1000);
  if (parsed.data.exp <= nowSec) {
    return {
      ok: false,
      error: makePulseRealtimeError(
        "PULSE_NOT_AUTHORIZED",
        "Guest credential has expired.",
      ),
    };
  }

  if (parsed.data.quizId !== options.expectedQuizId) {
    return {
      ok: false,
      error: makePulseRealtimeError(
        "PULSE_NOT_AUTHORIZED",
        "Guest credential is not valid for this quiz.",
      ),
    };
  }

  return {
    ok: true,
    quizId: parsed.data.quizId,
    participantId: parsed.data.participantId,
    exp: parsed.data.exp,
  };
}

/* ---------- Identity & membership resolver contracts ---------- */

export type PulseIdentityResult =
  | { ok: true; identity: PulseSocketIdentity }
  | { ok: false; error: PulseRealtimeError };

export type PulseMembershipResult =
  | { ok: true; viewer: PulseViewer }
  | { ok: false; error: PulseRealtimeError };

export interface PulseSocketIdentityResolver {
  resolveIdentity(input: {
    headers: Record<string, string | string[] | undefined>;
    auth: Record<string, unknown>;
    quizId?: string;
  }): Promise<PulseIdentityResult>;
}

export interface PulseMembershipResolver {
  resolveViewer(input: {
    quizId: string;
    identity: PulseSocketIdentity;
    requestPresenterView?: boolean;
  }): Promise<PulseMembershipResult>;
}

async function getDefaultSession(headers: Headers) {
  const { auth } = await import("@/lib/auth");
  return auth.api.getSession({ headers });
}

function toWebHeaders(
  raw: Record<string, string | string[] | undefined>,
): Headers {
  const headers = new Headers();
  for (const [key, value] of Object.entries(raw)) {
    if (Array.isArray(value)) {
      for (const item of value) headers.append(key, item);
    } else if (typeof value === "string") {
      headers.set(key, value);
    }
  }
  return headers;
}

/**
 * Default identity resolver reusing existing CCW Better Auth sessions,
 * Pulse Microsoft participant cookies, and signed quiz-bound guest tokens.
 */
export function createDefaultIdentityResolver(options: {
  guestSecret: string;
  baseUrl?: string;
  getSession?: (headers: Headers) => Promise<AuthSession | null>;
  nowMs?: () => number;
}): PulseSocketIdentityResolver {
  const baseUrl = options.baseUrl ?? "http://127.0.0.1:3000";
  return {
    async resolveIdentity({ headers, auth, quizId }) {
      const guestToken = auth?.guestToken;
      if (guestToken !== undefined) {
        if (!quizId) {
          return {
            ok: false,
            error: makePulseRealtimeError(
              "PULSE_NOT_AUTHORIZED",
              "Quiz ID is required for guest credentials.",
            ),
          };
        }
        const verified = verifyGuestRecoveryToken(guestToken, {
          expectedQuizId: quizId,
          secret: options.guestSecret,
          nowMs: options.nowMs?.(),
        });
        if (!verified.ok) return verified;
        return {
          ok: true,
          identity: {
            kind: "guest",
            quizId: verified.quizId,
            participantId: verified.participantId,
          },
        };
      }

      const webHeaders = toWebHeaders(headers);
      const session = await (options.getSession ?? getDefaultSession)(
        webHeaders,
      );
      if (session) {
        return {
          ok: true,
          identity: {
            kind: "user",
            userId: session.user.id,
            email: session.user.email,
            authProvider: String(session.session.authProvider ?? ""),
            access: String(session.user.access ?? "Member"),
            displayName: session.user.name || undefined,
          },
        };
      }

      const participant = await getPulseParticipantCookieIdentity(
        new Request(baseUrl, { headers: webHeaders }),
      );
      if (participant) {
        return {
          ok: true,
          identity: {
            kind: "participant",
            iitgUserId: participant.iitgUserId,
            email: participant.email,
            displayName: participant.displayName,
          },
        };
      }

      return {
        ok: false,
        error: makePulseRealtimeError(
          "PULSE_NOT_AUTHORIZED",
          "Sign in to connect to Pulse.",
        ),
      };
    },
  };
}

/**
 * Production MongoDB-backed membership resolver enforcing current host assignment,
 * presenter claim, removal, and block checks.
 */
export function createProductionMembershipResolver(): PulseMembershipResolver {
  return {
    async resolveViewer({ quizId, identity, requestPresenterView }) {
      await dbConnect();
      if (!/^[a-f\d]{24}$/i.test(quizId)) {
        return {
          ok: false,
          error: makePulseRealtimeError(
            "PULSE_QUIZ_NOT_FOUND",
            "Pulse quiz not found.",
          ),
        };
      }

      if (identity.kind === "user") {
        const instituteSession =
          identity.authProvider === "microsoft" &&
          providerForEmail(identity.email) === "microsoft";
        await linkHostAssignmentsForUser({
          userId: identity.userId,
          email: identity.email,
          authProvider: identity.authProvider,
        });
        const quiz = await PulseQuiz.findById(quizId)
          .select("_id ownerId coHostIds")
          .lean();
        if (!quiz) {
          return {
            ok: false,
            error: makePulseRealtimeError(
              "PULSE_QUIZ_NOT_FOUND",
              "Pulse quiz not found.",
            ),
          };
        }
        const isOwner =
          instituteSession && quiz.ownerId?.toString() === identity.userId;
        const isCoHost =
          instituteSession &&
          quiz.coHostIds.some((id) => id.toString() === identity.userId);
        const isAdmin = isHead(identity.access);
        if (isOwner || isCoHost || isAdmin) {
          const role = isOwner ? "owner" : isCoHost ? "cohost" : "admin";
          return {
            ok: true,
            viewer: {
              quizId,
              actor: {
                kind: "host",
                id: identity.userId,
                role,
                ...(identity.displayName
                  ? { displayName: identity.displayName }
                  : {}),
              },
              // Socket authorization derives control from the committed Redis lease.
              isPresenter: false,
              isPresenterView: requestPresenterView === true,
            },
          };
        }

        // Fall back to participant membership check for signed-in non-host IITG users.
        if (instituteSession) {
          const { authCollections, authUserId } = await import(
            "@/lib/authStore"
          );
          const { accounts } = await authCollections();
          const account = await accounts.findOne(
            {
              userId: { $in: [authUserId(identity.userId), identity.userId] },
              providerId: "microsoft",
            },
            { projection: { accountId: 1 } },
          );
          if (account?.accountId) {
            const participant = await PulseParticipant.findOne({
              quizId: quiz._id,
              "identity.iitgUserId": String(account.accountId),
            })
              .select("_id identity.displayName state")
              .lean();
            if (
              !participant ||
              participant.state.blocked ||
              participant.state.removed ||
              participant.state.registration !== "registered"
            ) {
              return {
                ok: false,
                error: makePulseRealtimeError(
                  "PULSE_NOT_AUTHORIZED",
                  PULSE_ACCESS_ENDED_MESSAGE,
                ),
              };
            }
            return {
              ok: true,
              viewer: {
                quizId,
                actor: {
                  kind: "participant",
                  id: String(account.accountId),
                  role: "participant",
                  displayName: participant.identity.displayName,
                },
                isPresenter: false,
              },
            };
          }
        }

        return {
          ok: false,
          error: makePulseRealtimeError(
            "PULSE_NOT_AUTHORIZED",
            "You do not have access to this quiz.",
          ),
        };
      }

      if (identity.kind === "guest" && identity.quizId !== quizId) {
        return {
          ok: false,
          error: makePulseRealtimeError(
            "PULSE_NOT_AUTHORIZED",
            "Guest credential is not valid for this quiz.",
          ),
        };
      }

      const quiz = await PulseQuiz.findById(quizId).select("_id").lean();
      if (!quiz) {
        return {
          ok: false,
          error: makePulseRealtimeError(
            "PULSE_QUIZ_NOT_FOUND",
            "Pulse quiz not found.",
          ),
        };
      }

      const participant = await PulseParticipant.findOne(
        identity.kind === "guest"
          ? { _id: identity.participantId, quizId: quiz._id }
          : {
              quizId: quiz._id,
              "identity.iitgUserId": identity.iitgUserId,
            },
      )
        .select("_id identity.displayName state")
        .lean();

      if (
        !participant ||
        participant.state.blocked ||
        participant.state.removed ||
        participant.state.registration !== "registered"
      ) {
        return {
          ok: false,
          error: makePulseRealtimeError(
            "PULSE_NOT_AUTHORIZED",
            PULSE_ACCESS_ENDED_MESSAGE,
          ),
        };
      }

      return {
        ok: true,
        viewer: {
          quizId,
          actor:
            identity.kind === "guest"
              ? {
                  kind: "guest",
                  id: participant._id.toString(),
                  role: "guest",
                  displayName: participant.identity.displayName,
                }
              : {
                  kind: "participant",
                  id: identity.iitgUserId,
                  role: "participant",
                  displayName: participant.identity.displayName,
                },
          isPresenter: false,
        },
      };
    },
  };
}
