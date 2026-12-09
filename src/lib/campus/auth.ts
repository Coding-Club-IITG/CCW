import { randomBytes } from "node:crypto";
import { symmetricEncodeJWT, symmetricDecodeJWT } from "better-auth/crypto";
import { verifyProviderIdToken } from "better-auth/oauth2";
import { microsoft } from "better-auth/social-providers";
import { cookies } from "next/headers";
import { NextResponse } from "next/server";
import {
  instituteIdentity,
  microsoftOptions,
  type CampusIdentity,
} from "@/lib/auth/institute";
import { webEnv } from "@/lib/env/web";
import { CAMPUS_AUTH_PATH, CAMPUS_INTERVIEWS_PATH } from "@/lib/constants";
import { AppResultError } from "@/lib/api/result";
import { publishedLink } from "@/lib/interviews/store";

const provider = microsoft({
  ...microsoftOptions,
  disableDefaultScope: true,
  scope: ["openid", "profile", "email"],
  disableProfilePhoto: true,
});
const callback = new URL(CAMPUS_AUTH_PATH + "/callback", webEnv.BASE_URL).href;
const sessionCookie = "ccw-campus";
const flowCookie = "ccw-campus-sign-in";
const options = {
  httpOnly: true,
  secure: callback.startsWith("https:"),
  sameSite: "lax" as const,
  path: "/",
};
const lifetime = 7 * 86400;

export async function campusIdentity() {
  const value = (await cookies()).get(sessionCookie)?.value;
  return value
    ? symmetricDecodeJWT<CampusIdentity>(
        value,
        webEnv.AUTH_SECRET,
        sessionCookie,
      )
    : null;
}
async function validateDestination(path: string) {
  if (path === CAMPUS_INTERVIEWS_PATH) return;
  if (path.startsWith(CAMPUS_INTERVIEWS_PATH + "/")) {
    await publishedLink(path.slice(CAMPUS_INTERVIEWS_PATH.length + 1));
    return;
  }
  throw new AppResultError({
    code: "VALIDATION_ERROR",
    message: "Invalid campus sign-in destination.",
  });
}

export async function beginSignIn(returnTo: string) {
  await validateDestination(returnTo);
  const state = randomBytes(32).toString("base64url");
  const codeVerifier = randomBytes(48).toString("base64url");
  const url = await provider.createAuthorizationURL({
    state,
    codeVerifier,
    redirectURI: callback,
  });
  url.searchParams.set("nonce", state);
  const response = NextResponse.redirect(url, 303);
  response.cookies.set(
    flowCookie,
    await symmetricEncodeJWT(
      { state, codeVerifier, returnTo },
      webEnv.AUTH_SECRET,
      flowCookie,
      600,
    ),
    { ...options, path: CAMPUS_AUTH_PATH, maxAge: 600 },
  );
  return response;
}
export async function finishSignIn(query: URLSearchParams) {
  const jar = await cookies();
  const value = jar.get(flowCookie)?.value;
  const flow =
    value &&
    (await symmetricDecodeJWT<{
      state: string;
      returnTo: string;
      codeVerifier: string;
    }>(value, webEnv.AUTH_SECRET, flowCookie));
  jar.set(flowCookie, "", {
    ...options,
    path: CAMPUS_AUTH_PATH,
    maxAge: 0,
  });
  if (!flow || query.get("state") !== flow.state)
    throw new AppResultError({
      code: "UNAUTHENTICATED",
      message: "Sign-in expired. Return to the campus page and try again.",
    });
  const destination = new URL(flow.returnTo, webEnv.BASE_URL);
  const code = query.get("code");
  let identity: CampusIdentity | null = null;
  if (code && !query.has("error")) {
    try {
      const tokens = await provider.validateAuthorizationCode({
        code,
        codeVerifier: flow.codeVerifier,
        redirectURI: callback,
      });
      if (
        tokens.idToken &&
        (await verifyProviderIdToken(provider, tokens.idToken, flow.state))
      )
        identity = instituteIdentity(await provider.getUserInfo(tokens));
    } catch {
      // A rejected or expired authorization code must never create a session
    }
  }
  await validateDestination(flow.returnTo);
  if (!identity) destination.searchParams.set("signInError", "1");
  const response = NextResponse.redirect(destination, 303);
  if (identity)
    response.cookies.set(
      sessionCookie,
      await symmetricEncodeJWT(
        identity,
        webEnv.AUTH_SECRET,
        sessionCookie,
        lifetime,
      ),
      { ...options, maxAge: lifetime },
    );
  return response;
}
