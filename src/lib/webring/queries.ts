import { toBsonSafe } from "@/lib/api/result";
import { connectMongoDB } from "@/lib/db/mongodb";
import type { PublicTeamMember } from "@/lib/users/team";
import { siteStatus, type RingSite } from "@/lib/webring/ring";

import User from "@/models/User";
import WebringEntry from "@/models/WebringEntry";

export async function profilesFor(ids: string[]) {
  const users = await User.find({ _id: { $in: ids } })
    .select(
      "name image access tenure managedModules roles bio githubId linkedinUrl pizza_count",
    )
    .lean();
  return new Map(
    users
      .filter((user) => user.name)
      .map((user) => [
        String(user._id),
        toBsonSafe(user) as unknown as PublicTeamMember,
      ]),
  );
}

export async function roster(withProfiles = false): Promise<RingSite[]> {
  await connectMongoDB();
  const entries = await WebringEntry.find({ active: true })
    .sort({ position: 1 })
    .select("handle url result failures checkedAt")
    .lean();
  const profiles =
    withProfiles && entries.length
      ? await profilesFor(entries.map((entry) => String(entry._id)))
      : null;
  return entries.map((entry) => ({
    handle: entry.handle,
    url: entry.url!,
    status: siteStatus(entry),
    checkedAt: entry.checkedAt?.toISOString(),
    profile: profiles?.get(String(entry._id)),
  }));
}
