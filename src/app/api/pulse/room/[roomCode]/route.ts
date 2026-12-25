import { NextRequest } from "next/server";
import mongoose, { type Types } from "mongoose";
import { err, ok, type AppResult } from "@/lib/api/result";
import { pulseRoute } from "@/lib/api/pulse";
import { logger } from "@/lib/logger";
import dbConnect from "@/lib/mongodb";
import {
  normalizeRoomCode,
  isPulseQuizEditable,
  type PulseQuizStatus,
} from "@/lib/pulse/constants";
import { getPulseParticipantIdentity } from "@/lib/pulse/participantAuth";
import { committedQuizStatus } from "@/lib/pulse/realtime/presenterBackend";
import {
  pulseRegistrationFieldsSchema,
  type PulseRegistrationField,
} from "@/lib/pulse/registrationSchemas";
import {
  resolvePulseEntry,
  type PulseEntryState,
  type ParticipantJoinState,
} from "@/lib/pulse/roomLookup";
import PulseQuiz, { type PulseQuizRecord } from "@/models/PulseQuiz";
import {
  consumeParticipantLookupLimit,
  consumeRoomLookupLimit,
} from "@/lib/pulse/roomLookupRateLimit";

export type PulseRoomLookupDto = {
  title: string;
  roomCode: string;
  status: PulseQuizStatus;
  scheduledAt: string | null;
  timezone: string;
} & (
  | { entry: "registration"; registrationFields: PulseRegistrationField[] }
  | { entry: Exclude<PulseEntryState, "registration"> }
);

async function getRoomLookup(
  request: NextRequest,
  roomCode: string,
): Promise<AppResult<PulseRoomLookupDto>> {
  const code = normalizeRoomCode(roomCode);
  try {
    if (!(await consumeRoomLookupLimit(request, code)))
      return err(
        "RATE_LIMITED",
        "Too many attempts. Please try again shortly.",
      );
  } catch {
    logger.warn("Pulse room lookup limiter unavailable", {
      operation: "pulse_room_lookup_limit",
    });
    return err("SERVICE_UNAVAILABLE", "Room lookup is temporarily unavailable");
  }
  if (!code) return err("NOT_FOUND", "Invalid room code");
  const joining = request.nextUrl.searchParams.get("join") === "1";
  const identity = joining ? await getPulseParticipantIdentity(request) : null;
  if (joining && !identity)
    return err("UNAUTHENTICATED", "Sign in with your IITG account to continue");
  if (identity) {
    try {
      if (!(await consumeParticipantLookupLimit(identity.iitgUserId)))
        return err(
          "RATE_LIMITED",
          "Too many attempts. Please try again shortly.",
        );
    } catch {
      logger.warn("Pulse participant lookup limiter unavailable", {
        operation: "pulse_room_lookup_limit",
      });
      return err(
        "SERVICE_UNAVAILABLE",
        "Room lookup is temporarily unavailable",
      );
    }
  }

  await dbConnect();
  const quiz = await PulseQuiz.findOne({
    roomCode: code,
    ...(!joining ? { status: { $in: ["draft", "scheduled"] } } : {}),
  })
    .select(
      "title roomCode status schedule registration.maxParticipants registration.allowLateJoin registration.allowIITGAccounts participantCount checkpoint.liveVersion" +
        (identity ? " registration.fields" : ""),
    )
    .lean<
      Pick<
        PulseQuizRecord,
        | "title"
        | "roomCode"
        | "status"
        | "schedule"
        | "registration"
        | "participantCount"
        | "checkpoint"
      > & { _id: Types.ObjectId }
    >();
  if (!quiz) return err("NOT_FOUND", "Invalid room code");
  try {
    quiz.status = await committedQuizStatus(quiz);
  } catch {
    return err("SERVICE_UNAVAILABLE", "Quiz state is temporarily unavailable");
  }

  // Phase 3.4/3.5 own the participant model and all writes; use the documented
  // collection and identity/state projection until their model is merged.
  const participant = identity
    ? await mongoose.connection
        .db!.collection<{ state: ParticipantJoinState }>("pulse_participants")
        .findOne(
          {
            quizId: quiz._id,
            "identity.iitgUserId": identity.iitgUserId,
            $or: [
              { "state.blocked": true },
              {
                "state.registration": "registered",
                "state.removed": { $ne: true },
              },
            ],
          },
          { projection: { _id: 0, state: 1 }, sort: { "state.blocked": -1 } },
        )
    : null;
  const entry = resolvePulseEntry(quiz, participant?.state);
  if (!entry.ok) return entry;

  const details = {
    title: quiz.title,
    roomCode: quiz.roomCode,
    status: quiz.status,
    scheduledAt: isPulseQuizEditable(quiz.status)
      ? (quiz.schedule?.scheduledAt?.toISOString() ?? null)
      : null,
    timezone: quiz.schedule?.timezone ?? "Asia/Kolkata",
  };

  if (entry.data === "registration") {
    const fields = pulseRegistrationFieldsSchema.safeParse(
      quiz.registration?.fields ?? [],
    );
    if (!fields.success)
      return err(
        "SERVICE_UNAVAILABLE",
        "Registration is temporarily unavailable",
      );
    return ok<PulseRoomLookupDto>({
      ...details,
      entry: "registration",
      registrationFields: fields.data,
    });
  }

  return ok<PulseRoomLookupDto>({ ...details, entry: entry.data });
}

export async function GET(
  request: NextRequest,
  context: { params: Promise<{ roomCode: string }> },
) {
  const response = await pulseRoute(request, async () =>
    getRoomLookup(request, (await context.params).roomCode),
  );
  if (response.status === 429) response.headers.set("Retry-After", "60");
  return response;
}
