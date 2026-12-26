import { pulseRoute } from "@/lib/api/pulse";
import {
  getParticipantResponses,
  manageParticipant,
} from "@/lib/pulse/participants";

type Context = { params: Promise<{ quizId: string; participantId: string }> };

export function GET(request: Request, context: Context) {
  return pulseRoute(request, async () => {
    const { quizId, participantId } = await context.params;
    return getParticipantResponses(request, quizId, participantId, true);
  });
}

export function PATCH(request: Request, context: Context) {
  return pulseRoute(request, async () => {
    const { quizId, participantId } = await context.params;
    return manageParticipant(request, quizId, participantId, true);
  });
}
