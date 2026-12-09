import { currentOrganizer, interviewResponse } from "@/lib/interviews/http";
import { rosterCsv } from "@/lib/interviews/roster";
import { readOrganizer } from "@/lib/interviews/store";
export function GET(_: Request, ctx: { params: Promise<{ id: string }> }) {
  return interviewResponse(async () => {
    const view = await readOrganizer(
      await currentOrganizer(),
      (await ctx.params).id,
    );
    return new Response("\uFEFF" + rosterCsv(view), {
      headers: {
        "Content-Type": "text/csv; charset=utf-8",
        "Content-Disposition": 'attachment; filename="interview-roster.csv"',
      },
    });
  });
}
