import { updateSchema } from "@/lib/interviews/calendar";
import {
  currentOrganizer,
  input,
  interviewResponse,
} from "@/lib/interviews/http";
import { editLink, readOrganizer } from "@/lib/interviews/store";
type Context = { params: Promise<{ id: string }> };
export function GET(_: Request, ctx: Context) {
  return interviewResponse(async () =>
    readOrganizer(await currentOrganizer(), (await ctx.params).id),
  );
}
export function POST(request: Request, ctx: Context) {
  return interviewResponse(async () => {
    const organizer = await currentOrganizer();
    const { edit, revision } = await input(request, updateSchema);
    return editLink(organizer, (await ctx.params).id, revision, edit);
  });
}
