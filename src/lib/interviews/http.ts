import { headers } from "next/headers";
import { notFound } from "next/navigation";
import type { z } from "zod";
import { interviewOrganizer } from "@/lib/access/interviews";
import { AppResultError, parseJson } from "@/lib/api/result";
import { privateResponse } from "@/lib/api/privateResponse";
import { auth } from "@/lib/auth/server";
import { fail, missing } from "./store";

export async function currentOrganizer() {
  const session = await auth.api.getSession({ headers: await headers() });
  return interviewOrganizer(session?.user) ?? missing();
}
export async function input<T>(request: Request, schema: z.ZodType<T>) {
  if (
    request.headers.get("content-type")?.split(";")[0].trim().toLowerCase() !==
    "application/json"
  )
    fail("VALIDATION_ERROR", "Send a JSON request.");
  const result = await parseJson(request, schema);
  if (!result.ok) throw new AppResultError(result.error);
  return result.data;
}
export async function pageRead<T>(work: () => Promise<T>) {
  try {
    return await work();
  } catch (error) {
    if (error instanceof AppResultError && error.detail.code === "NOT_FOUND")
      notFound();
    throw error;
  }
}
export function interviewResponse(work: () => Promise<unknown>) {
  return privateResponse("interview_request", work);
}
