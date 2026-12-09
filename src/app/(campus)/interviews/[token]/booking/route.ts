import { claimSchema } from "@/lib/interviews/calendar";
import { campusIdentity } from "@/lib/campus/auth";
import { input, interviewResponse } from "@/lib/interviews/http";
import {
  bookSlot,
  fail,
  participantView,
  publishedLink,
} from "@/lib/interviews/store";

type Context = { params: Promise<{ token: string }> };
async function participant(ctx: Context) {
  const { token } = await ctx.params;
  const link = await publishedLink(token);
  const who =
    (await campusIdentity()) ??
    fail("UNAUTHENTICATED", "Sign in with your IITG account.");
  return { link, who, token };
}
export function GET(_: Request, ctx: Context) {
  return interviewResponse(async () => {
    const { link, who } = await participant(ctx);
    return participantView(link, who);
  });
}
export function POST(request: Request, ctx: Context) {
  return interviewResponse(async () => {
    const { token, who } = await participant(ctx);
    return bookSlot(token, who, await input(request, claimSchema));
  });
}
