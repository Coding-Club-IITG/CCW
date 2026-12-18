import { pulseRoute } from "@/lib/api/pulse";
import { openLobby } from "@/lib/pulse/quizzes";

type Context = { params: Promise<{ quizId: string }> };

export function POST(request: Request, context: Context) {
  return pulseRoute(request, async () =>
    openLobby(request, (await context.params).quizId),
  );
}
