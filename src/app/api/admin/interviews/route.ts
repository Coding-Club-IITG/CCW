import { createSchema } from "@/lib/interviews/calendar";
import {
  currentOrganizer,
  input,
  interviewResponse,
} from "@/lib/interviews/http";
import { createLink } from "@/lib/interviews/store";
export function POST(request: Request) {
  return interviewResponse(async () =>
    createLink(await currentOrganizer(), await input(request, createSchema)),
  );
}
