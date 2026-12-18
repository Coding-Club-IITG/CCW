import type { BetterAuthPlugin } from "better-auth";
import { createAuthEndpoint } from "better-auth/api";
import { generateState, parseState } from "better-auth/oauth2";
import { microsoft } from "better-auth/social-providers";
import { z } from "zod";

import { err, ok } from "@/lib/api/result";
import { normalizeEmail, providerForEmail } from "@/lib/authPolicy";
import { webEnv } from "@/lib/env/web";
import { logger } from "@/lib/logger";
import { normalizeRoomCode } from "@/lib/pulse/constants";
import {
  encodeParticipantSession,
  participantCookie,
} from "@/lib/pulse/participantAuth";

const callbackPath = "/pulse-participant/callback";
const provider = microsoft({
  clientId: webEnv.AZURE_CLIENT_ID,
  clientSecret: webEnv.AZURE_CLIENT_SECRET,
  tenantId: webEnv.AZURE_TENANT_ID,
  prompt: "select_account",
  disableProfilePhoto: true,
  disableDefaultScope: true,
  scope: ["openid", "profile", "email", "User.Read"],
});
const redirectURI = new URL(`/api/auth${callbackPath}`, webEnv.BASE_URL).href;

export const pulseParticipantAuthPlugin = {
  id: "pulse-participant",
  endpoints: {
    startPulseParticipantSignIn: createAuthEndpoint(
      "/pulse-participant/start",
      {
        method: "POST",
        body: z.object({ code: z.string() }).strict(),
        requireHeaders: true,
      },
      async (ctx) => {
        const origin = ctx.headers?.get("origin");
        if (
          !origin ||
          ![webEnv.BASE_URL, ...webEnv.TRUSTED_ORIGINS].some(
            (value) => new URL(value).origin === origin,
          )
        )
          return ctx.json(err("FORBIDDEN", "Request origin is not allowed."), {
            status: 403,
          });
        const code = normalizeRoomCode(ctx.body.code);
        if (!code)
          return ctx.json(err("VALIDATION_ERROR", "Invalid room code"), {
            status: 400,
          });

        const { state, codeVerifier } = await generateState(ctx, undefined, {
          purpose: "pulse-participant",
          roomCode: code,
        });
        const url = await provider.createAuthorizationURL({
          state,
          codeVerifier,
          redirectURI,
        });
        return ctx.json(ok({ url: url.toString() }));
      },
    ),
    finishPulseParticipantSignIn: createAuthEndpoint(
      callbackPath,
      {
        method: "GET",
        query: z.object({
          state: z.string().optional(),
          code: z.string().optional(),
          error: z.string().optional(),
        }),
        requireHeaders: true,
      },
      async (ctx) => {
        let destination = "/pulse";
        let failure = "sign-in-failed";
        try {
          const state = await parseState(ctx);
          const roomCode = normalizeRoomCode(state.roomCode);
          if (
            state.purpose === "pulse-participant" &&
            roomCode &&
            !state.link
          ) {
            destination = `/pulse?code=${roomCode}`;
            if (ctx.query.error === "access_denied")
              failure = "sign-in-cancelled";
            else if (!ctx.query.error && ctx.query.code) {
              const tokens = await provider.validateAuthorizationCode({
                code: ctx.query.code,
                codeVerifier: state.codeVerifier,
                redirectURI,
              });
              if (
                !tokens?.idToken ||
                !provider.verifyIdToken ||
                !(await provider.verifyIdToken(tokens.idToken))
              ) {
                failure = "sign-in-failed";
              } else {
                const profile = await provider.getUserInfo(tokens);
                const email = normalizeEmail(profile?.user.email ?? "");
                if (
                  profile?.data.tid !== webEnv.AZURE_TENANT_ID ||
                  !profile.user.id ||
                  providerForEmail(email) !== "microsoft"
                )
                  failure = "incorrect-account";
                else {
                  const session = await encodeParticipantSession({
                    iitgUserId: String(profile.user.id),
                    email,
                    displayName: profile.user.name || email.split("@")[0],
                  });
                  ctx.setCookie(
                    participantCookie.name,
                    session,
                    participantCookie.attributes,
                  );
                  failure = "";
                }
              }
            }
          }
        } catch (error) {
          logger.warn("Pulse participant sign-in failed", {
            operation: "pulse_participant_auth",
            errorName: error instanceof Error ? error.name : "UnknownError",
          });
        }
        throw ctx.redirect(failure ? `${destination}#${failure}` : destination);
      },
    ),
  },
} satisfies BetterAuthPlugin;
