import { NextRequest } from "next/server";
import { err, ok, type AppResult } from "@/lib/api/result";
import { jsonResult } from "@/lib/api/result.server";
import dbConnect from "@/lib/mongodb";
import { getPulseParticipantIdentity } from "@/lib/pulse/participantAuth";
import { normalizeRoomCode, type PulseQuizStatus } from "@/lib/pulse/constants";
import PulseQuiz, { type PulseQuizRecord } from "@/models/PulseQuiz";

export type PulseRoomLookupDto = {
  title: string;
  roomCode: string;
  status: PulseQuizStatus;
  scheduledAt: string | null;
  timezone: string;
};

async function getRoomLookup(
  request: NextRequest,
  roomCode: string,
): Promise<AppResult<PulseRoomLookupDto>> {
  await dbConnect();

  const code = normalizeRoomCode(roomCode);
  if (!code) return err("NOT_FOUND", "Invalid room code");
  const joining = request.nextUrl.searchParams.get("join") === "1";
  if (joining && !(await getPulseParticipantIdentity(request)))
    return err("UNAUTHENTICATED", "Sign in with your IITG account to continue");

  const quiz = await PulseQuiz.findOne({ roomCode: code })
    .select("title roomCode status schedule")
    .lean<
      Pick<PulseQuizRecord, "title" | "roomCode" | "status" | "schedule">
    >();

  if (!quiz) return err("NOT_FOUND", "Invalid room code");
  if (!joining && !["draft", "scheduled"].includes(quiz.status))
    return err("NOT_FOUND", "Invalid room code");

  return ok({
    title: quiz.title,
    roomCode: quiz.roomCode,
    status: quiz.status,
    scheduledAt: quiz.schedule?.scheduledAt?.toISOString() ?? null,
    timezone: quiz.schedule?.timezone ?? "Asia/Kolkata",
  });
}

export async function GET(
  request: NextRequest,
  context: { params: Promise<{ roomCode: string }> },
) {
  const { roomCode } = await context.params;
  const result = await getRoomLookup(request, roomCode);
  return jsonResult(result, { headers: { "Cache-Control": "no-store" } });
}
