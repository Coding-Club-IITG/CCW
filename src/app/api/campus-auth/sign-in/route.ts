import { CAMPUS_INTERVIEWS_PATH } from "@/lib/constants";
import { beginSignIn } from "@/lib/campus/auth";
import { privateResponse } from "@/lib/api/privateResponse";

export function GET(request: Request) {
  return privateResponse("campus_sign_in", () =>
    beginSignIn(
      new URL(request.url).searchParams.get("returnTo") ??
        CAMPUS_INTERVIEWS_PATH,
    ),
  );
}
