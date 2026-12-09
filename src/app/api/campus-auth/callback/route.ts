import { finishSignIn } from "@/lib/campus/auth";
import { privateResponse } from "@/lib/api/privateResponse";

export function GET(request: Request) {
  return privateResponse("campus_sign_in_callback", () =>
    finishSignIn(new URL(request.url).searchParams),
  );
}
