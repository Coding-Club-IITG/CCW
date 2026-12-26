import mongoose from "mongoose";
import { z } from "zod";

import { requireAdmin, requirePulseHost } from "@/lib/api/pulse";
import {
  err,
  ok,
  parseJson,
  parseSearchParams,
  type AppResult,
} from "@/lib/api/result";
import { parseObjectId } from "@/lib/api/result.server";
import { paginationQueryFields } from "@/lib/api/schemas/boundary";
import { dbConnect } from "@/lib/mongodb";
import { paginatedResponse, parsePagination } from "@/lib/pagination";
import { recordAudit } from "@/lib/pulse/audit";
import type {
  PulseAuditEventType,
  PulseHostRole,
  PulseParticipantRegistrationState,
  PulseRegistrationFieldType,
} from "@/lib/pulse/constants";
import { getPulseParticipantIdentity } from "@/lib/pulse/participantAuth";
import {
  pulseRegistrationFieldsSchema,
  type PulseRegistrationAnswer,
} from "@/lib/pulse/registrationSchemas";
import { PULSE_ACCESS_ENDED_MESSAGE } from "@/lib/pulse/roomLookup";
import PulseParticipant, {
  type PulseParticipantRecord,
} from "@/models/PulseParticipant";
import PulseQuiz from "@/models/PulseQuiz";

export const PULSE_PARTICIPANT_ACTIONS = [
  "remove",
  "block",
  "unblock",
] as const;
export type PulseParticipantAction = (typeof PULSE_PARTICIPANT_ACTIONS)[number];

export const pulseParticipantActionSchema = z.strictObject({
  action: z.enum(PULSE_PARTICIPANT_ACTIONS),
});

export const pulseParticipantQuerySchema = z.strictObject({
  ...paginationQueryFields,
});

export type PulseParticipantDisplayState =
  | "registered"
  | "pending"
  | "removed"
  | "blocked";

export type PulseParticipantSummaryDto = {
  id: string;
  label: string;
  registrationState: PulseParticipantRegistrationState;
  displayState: PulseParticipantDisplayState;
  removed: boolean;
  blocked: boolean;
  registeredAt: string;
  removedAt: string | null;
  blockedAt: string | null;
  hasResponses: boolean;
};

export type PulseParticipantResponsesDto = {
  id: string;
  label: string;
  displayState: PulseParticipantDisplayState;
  fields: Array<{
    fieldId: string;
    label: string;
    type: PulseRegistrationFieldType;
    answer: PulseRegistrationAnswer | null;
  }>;
  extraResponses: Array<{
    key: string;
    answer: unknown;
  }>;
};

export type PulseAuthorizedParticipant = {
  participantId: string;
  displayName: string;
  iitgUserId: string;
};

type ManagerRole = PulseHostRole | "admin";

type ParticipantLean = Pick<
  PulseParticipantRecord,
  "identity" | "state" | "registeredAt" | "registrationResponses"
> & {
  _id: mongoose.Types.ObjectId;
};

type ParticipantSummaryLean = Omit<
  ParticipantLean,
  "registrationResponses"
> & {
  hasResponses: boolean;
};

function deriveDisplayState(state: {
  registration: string;
  removed: boolean;
  blocked: boolean;
}): PulseParticipantDisplayState {
  if (state.blocked) return "blocked";
  if (state.removed || state.registration === "removed") return "removed";
  if (state.registration === "registered") return "registered";
  return "pending";
}

function hasAnyResponse(responses: unknown): boolean {
  return (
    responses !== null &&
    typeof responses === "object" &&
    !Array.isArray(responses) &&
    Object.keys(responses as Record<string, unknown>).length > 0
  );
}

function summaryDto(
  participant: ParticipantSummaryLean,
): PulseParticipantSummaryDto {
  const { state } = participant;
  return {
    id: participant._id.toString(),
    label: participant.identity.displayName,
    registrationState: state.registration,
    displayState: deriveDisplayState(state),
    removed: state.removed,
    blocked: state.blocked,
    registeredAt: participant.registeredAt.toISOString(),
    removedAt: state.removedAt?.toISOString() ?? null,
    blockedAt: state.blockedAt?.toISOString() ?? null,
    hasResponses: participant.hasResponses,
  };
}

async function authorizeManager(
  request: Request,
  quizId: string,
  adminOnly: boolean,
): Promise<
  AppResult<{
    quizId: mongoose.Types.ObjectId;
    role: ManagerRole;
    userId: string;
  }>
> {
  await dbConnect();
  if (adminOnly) {
    const admin = await requireAdmin(request);
    if (!admin.ok) return admin;
    const parsedQuizId = parseObjectId(quizId, "quizId");
    if (!parsedQuizId.ok) return parsedQuizId;
    const quiz = await PulseQuiz.findById(quizId).select("_id").lean();
    if (!quiz) return err("PULSE_QUIZ_NOT_FOUND", "Pulse quiz not found.");
    return ok({
      quizId: quiz._id,
      role: "admin" as const,
      userId: admin.data.user.id,
    });
  }
  const host = await requirePulseHost(request, quizId);
  if (!host.ok) return host;
  return ok({
    quizId: host.data.quiz._id,
    role: host.data.role,
    userId: host.data.userId,
  });
}

/**
 * Authorization check for participant-facing quiz endpoints.
 * Rejects unregistered, removed, and blocked participants with the same
 * generic "access ended" state.
 */
export async function requirePulseParticipant(
  request: Request,
  quizId: string,
): Promise<AppResult<PulseAuthorizedParticipant>> {
  const identity = await getPulseParticipantIdentity(request);
  if (!identity) {
    return err("UNAUTHENTICATED", "Sign in with your IITG account to continue");
  }
  const parsedQuizId = parseObjectId(quizId, "quizId");
  if (!parsedQuizId.ok) return parsedQuizId;

  await dbConnect();
  const quiz = await PulseQuiz.findById(quizId).select("_id").lean();
  if (!quiz) return err("PULSE_QUIZ_NOT_FOUND", "Pulse quiz not found.");

  const participant = await PulseParticipant.findOne({
    quizId: quiz._id,
    "identity.iitgUserId": identity.iitgUserId,
  })
    .select("_id identity.displayName state")
    .lean<Pick<ParticipantLean, "_id" | "identity" | "state">>();

  if (
    !participant ||
    participant.state.blocked ||
    participant.state.removed ||
    participant.state.registration !== "registered"
  ) {
    return err("FORBIDDEN", PULSE_ACCESS_ENDED_MESSAGE);
  }

  return ok({
    participantId: participant._id.toString(),
    displayName: participant.identity.displayName,
    iitgUserId: identity.iitgUserId,
  });
}

export async function listParticipants(
  request: Request,
  quizId: string,
  adminOnly = false,
): Promise<
  AppResult<ReturnType<typeof paginatedResponse<PulseParticipantSummaryDto>>>
> {
  const authorization = await authorizeManager(request, quizId, adminOnly);
  if (!authorization.ok) return authorization;

  const searchParams = new URL(request.url).searchParams;
  const parsed = parseSearchParams(searchParams, pulseParticipantQuerySchema);
  if (!parsed.ok) return parsed;
  const { page, limit, skip } = parsePagination(searchParams);

  const filter = { quizId: authorization.data.quizId };
  const [rows, total] = await Promise.all([
    PulseParticipant.aggregate<ParticipantSummaryLean>([
      { $match: filter },
      { $sort: { createdAt: 1, _id: 1 } },
      { $skip: skip },
      { $limit: limit },
      {
        $project: {
          "identity.displayName": 1,
          state: 1,
          registeredAt: 1,
          hasResponses: {
            $cond: [
              { $eq: [{ $type: "$registrationResponses" }, "object"] },
              {
                $gt: [
                  { $size: { $objectToArray: "$registrationResponses" } },
                  0,
                ],
              },
              false,
            ],
          },
        },
      },
    ]),
    PulseParticipant.countDocuments(filter),
  ]);

  return ok(paginatedResponse(rows.map(summaryDto), total, page, limit));
}

export async function getParticipantResponses(
  request: Request,
  quizId: string,
  participantId: string,
  adminOnly = false,
): Promise<AppResult<PulseParticipantResponsesDto>> {
  const authorization = await authorizeManager(request, quizId, adminOnly);
  if (!authorization.ok) return authorization;
  const parsedParticipantId = parseObjectId(participantId, "participantId");
  if (!parsedParticipantId.ok) return parsedParticipantId;

  const [quiz, participant] = await Promise.all([
    PulseQuiz.findById(authorization.data.quizId)
      .select("registration.fields")
      .lean(),
    PulseParticipant.findOne({
      _id: participantId,
      quizId: authorization.data.quizId,
    })
      .select("identity.displayName state registrationResponses")
      .lean<ParticipantLean>(),
  ]);

  if (!quiz) return err("PULSE_QUIZ_NOT_FOUND", "Pulse quiz not found.");
  if (!participant) return err("NOT_FOUND", "Participant not found.");

  const parsedFields = pulseRegistrationFieldsSchema.safeParse(
    quiz.registration?.fields ?? [],
  );
  const configuredFields = parsedFields.success ? parsedFields.data : [];
  const rawResponses =
    participant.registrationResponses &&
    typeof participant.registrationResponses === "object" &&
    !Array.isArray(participant.registrationResponses)
      ? (participant.registrationResponses as Record<string, unknown>)
      : {};

  const configuredIds = new Set(configuredFields.map((field) => field.fieldId));
  const fields = configuredFields.map((field) => ({
    fieldId: field.fieldId,
    label: field.label,
    type: field.type,
    answer: Object.hasOwn(rawResponses, field.fieldId)
      ? (rawResponses[field.fieldId] as PulseRegistrationAnswer)
      : null,
  }));
  const extraResponses = Object.keys(rawResponses)
    .filter((key) => !configuredIds.has(key))
    .map((key) => ({ key, answer: rawResponses[key] }));

  return ok({
    id: participant._id.toString(),
    label: participant.identity.displayName,
    displayState: deriveDisplayState(participant.state),
    fields,
    extraResponses,
  });
}

export async function manageParticipant(
  request: Request,
  quizId: string,
  participantId: string,
  adminOnly = false,
): Promise<AppResult<PulseParticipantSummaryDto>> {
  const authorization = await authorizeManager(request, quizId, adminOnly);
  if (!authorization.ok) return authorization;
  const parsedParticipantId = parseObjectId(participantId, "participantId");
  if (!parsedParticipantId.ok) return parsedParticipantId;

  const parsedBody = await parseJson(request, pulseParticipantActionSchema);
  if (!parsedBody.ok) return parsedBody;

  const { action } = parsedBody.data;
  const { userId } = authorization.data;
  const actorId = new mongoose.Types.ObjectId(userId);
  let result!: AppResult<PulseParticipantSummaryDto>;

  await mongoose.connection.transaction(async (session) => {
    const quiz = await PulseQuiz.findById(authorization.data.quizId)
      .select("_id ownerId coHostIds")
      .session(session)
      .lean();
    if (!quiz) {
      result = err("PULSE_QUIZ_NOT_FOUND", "Pulse quiz not found.");
      return;
    }

    const role: ManagerRole | null = adminOnly
      ? "admin"
      : quiz.ownerId?.toString() === userId
        ? "owner"
        : quiz.coHostIds.some((id) => id.toString() === userId)
          ? "cohost"
          : null;
    if (!role) {
      result = err("PULSE_NOT_HOST", "No host assignment for this quiz.");
      return;
    }

    const current = await PulseParticipant.findOne({
      _id: participantId,
      quizId: quiz._id,
    })
      .session(session)
      .lean<ParticipantLean>();
    if (!current) {
      result = err("NOT_FOUND", "Participant not found.");
      return;
    }

    const previousState = deriveDisplayState(current.state);
    const now = new Date();
    let updated: ParticipantLean | null = null;
    let auditType: PulseAuditEventType;

    if (action === "remove") {
      if (
        current.state.removed ||
        current.state.registration === "removed"
      ) {
        result = err("CONFLICT", "Participant has already been removed.");
        return;
      }
      const wasActive =
        current.state.registration === "registered" && !current.state.removed;
      updated = await PulseParticipant.findOneAndUpdate(
        {
          _id: participantId,
          quizId: quiz._id,
          "state.removed": { $ne: true },
          "state.registration": { $ne: "removed" },
        },
        {
          $set: {
            "state.registration": "removed",
            "state.removed": true,
            "state.removedAt": now,
            "state.removedBy": actorId,
          },
        },
        { returnDocument: "after", session },
      ).lean<ParticipantLean>();
      if (!updated) {
        result = err("CONFLICT", "Participant has already been removed.");
        return;
      }
      if (wasActive) {
        await PulseQuiz.updateOne(
          { _id: quiz._id, participantCount: { $gt: 0 } },
          { $inc: { participantCount: -1 } },
          { session },
        );
      }
      auditType = "participant.removed";
    } else if (action === "block") {
      if (current.state.blocked) {
        result = err("CONFLICT", "Participant is already blocked.");
        return;
      }
      updated = await PulseParticipant.findOneAndUpdate(
        {
          _id: participantId,
          quizId: quiz._id,
          "state.blocked": { $ne: true },
        },
        {
          $set: {
            "state.blocked": true,
            "state.blockedAt": now,
            "state.blockedBy": actorId,
          },
        },
        { returnDocument: "after", session },
      ).lean<ParticipantLean>();
      if (!updated) {
        result = err("CONFLICT", "Participant is already blocked.");
        return;
      }
      auditType = "participant.blocked";
    } else {
      if (!current.state.blocked) {
        result = err("CONFLICT", "Participant is not blocked.");
        return;
      }
      updated = await PulseParticipant.findOneAndUpdate(
        {
          _id: participantId,
          quizId: quiz._id,
          "state.blocked": true,
        },
        {
          $set: {
            "state.blocked": false,
            "state.unblockedAt": now,
            "state.unblockedBy": actorId,
          },
        },
        { returnDocument: "after", session },
      ).lean<ParticipantLean>();
      if (!updated) {
        result = err("CONFLICT", "Participant is not blocked.");
        return;
      }
      auditType = "participant.unblocked";
    }

    await recordAudit(
      {
        quizId: quiz._id,
        type: auditType,
        actor: { userId: actorId, role },
        target: { type: "participant", id: participantId },
        metadata: { previousState },
      },
      { session },
    );

    result = ok(
      summaryDto({
        ...updated,
        hasResponses: hasAnyResponse(updated.registrationResponses),
      }),
    );
  });

  return result;
}
