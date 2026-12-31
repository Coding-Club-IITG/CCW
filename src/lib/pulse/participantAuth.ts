import { parseCookies } from "better-auth/cookies";
import { symmetricDecodeJWT, symmetricEncodeJWT } from "better-auth/crypto";
import { z } from "zod";

import { providerForEmail } from "@/lib/authPolicy";
import { authCollections, authUserId } from "@/lib/authStore";
import { webEnv } from "@/lib/env/web";

const sessionPurpose = "pulse-participant";
const sessionSeconds = 8 * 60 * 60;
// The session has its own cookie and encryption context; CCW never reads it.
export const participantCookie = {
  name: `${webEnv.BASE_URL.startsWith("https:") ? "__Secure-" : ""}pulse.participant`,
  attributes: {
    httpOnly: true,
    secure: webEnv.BASE_URL.startsWith("https:"),
    sameSite: "lax" as const,
    path: "/api/pulse",
    maxAge: sessionSeconds,
  },
};

const identitySchema = z.object({
  iitgUserId: z.string().min(1).max(256),
  email: z.email().refine((email) => providerForEmail(email) === "microsoft"),
  displayName: z.string().min(1).max(256),
});

export type PulseParticipantIdentity = z.infer<typeof identitySchema>;

export function encodeParticipantSession(identity: PulseParticipantIdentity) {
  return symmetricEncodeJWT(
    identitySchema.parse(identity),
    webEnv.AUTH_SECRET,
    sessionPurpose,
    sessionSeconds,
  );
}

export async function getPulseParticipantCookieIdentity(
  request: Request,
): Promise<PulseParticipantIdentity | null> {
  const token = parseCookies(request.headers.get("cookie") ?? "").get(
    participantCookie.name,
  );
  if (token) {
    const decoded = await symmetricDecodeJWT<unknown>(
      token,
      webEnv.AUTH_SECRET,
      sessionPurpose,
    );
    const parsed = identitySchema.safeParse(decoded);
    if (parsed.success) return parsed.data;
  }
  return null;
}

export async function getPulseParticipantIdentity(
  request: Request,
): Promise<PulseParticipantIdentity | null> {
  const participant = await getPulseParticipantCookieIdentity(request);
  if (participant) return participant;
  // Reuse a verified Microsoft CCW session, resolving the same provider subject.
  const { auth } = await import("@/lib/auth");
  const session = await auth.api.getSession({ headers: request.headers });
  if (
    !session ||
    session.session.authProvider !== "microsoft" ||
    providerForEmail(session.user.email) !== "microsoft"
  )
    return null;

  const { accounts } = await authCollections();
  const account = await accounts.findOne(
    {
      userId: { $in: [authUserId(session.user.id), session.user.id] },
      providerId: "microsoft",
    },
    { projection: { accountId: 1 } },
  );
  const parsed = identitySchema.safeParse({
    iitgUserId: account?.accountId,
    email: session.user.email,
    displayName: session.user.name || session.user.email.split("@")[0],
  });
  return parsed.success ? parsed.data : null;
}
