import { microsoft } from "better-auth/social-providers";
import { normalizeEmail, providerForEmail } from "@/lib/auth/policy";
import { webEnv } from "@/lib/env/web";

export const microsoftOptions = {
  clientId: webEnv.AZURE_CLIENT_ID,
  clientSecret: webEnv.AZURE_CLIENT_SECRET,
  tenantId: webEnv.AZURE_TENANT_ID,
  scope: ["User.Read", "offline_access"],
  prompt: "select_account" as const,
  disableImplicitSignUp: true,
  disableSignUp: true,
};
export const instituteProvider = microsoft(microsoftOptions);

export function instituteIdentity(
  profile: {
    user: { email?: string | null; name?: string | null };
    data: { tid?: unknown; sub?: unknown };
  } | null,
) {
  if (
    !profile?.user ||
    profile.data.tid !== webEnv.AZURE_TENANT_ID ||
    typeof profile.data.sub !== "string" ||
    !profile.data.sub.trim()
  )
    return null;
  const email = normalizeEmail(profile.user.email ?? "");
  if (providerForEmail(email) !== "microsoft") return null;
  return {
    tenant: webEnv.AZURE_TENANT_ID,
    subject: profile.data.sub,
    email,
    name: (profile.user.name ?? "").slice(0, 160),
  };
}

export type CampusIdentity = NonNullable<ReturnType<typeof instituteIdentity>>;
