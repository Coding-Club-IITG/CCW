import { pulseRoute } from "@/lib/api/pulse";
import { listParticipants } from "@/lib/pulse/participants";

type Context = { params: Promise<{ quizId: string }> };

export function GET(request: Request, context: Context) {
  return pulseRoute(request, async () =>
    listParticipants(request, (await context.params).quizId, false),
  );
}
