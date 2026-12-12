import {
  WEBRING_FAILURE_LIMIT,
  type WebringCheck,
  type WebringStatus,
} from "@/lib/constants";
import { SITE_URL } from "@/lib/seo/metadata";
import { getDisplayName } from "@/lib/users/identity";
import type { PublicTeamMember } from "@/lib/users/team";

export function homepageLinks(handle: string) {
  const hub = SITE_URL + "/webring";
  return [
    { label: "Coding Club IITG webring", href: hub },
    { directional: true, label: "Next site", href: hub + "/next/" + handle },
    {
      directional: true,
      label: "Previous site",
      href: hub + "/prev/" + handle,
    },
    { label: "Random site", href: hub + "/rand", optional: true },
  ];
}

export function siteStatus({
  failures,
  result,
}: {
  failures: number;
  result?: WebringCheck | null;
}): WebringStatus {
  if (failures >= WEBRING_FAILURE_LIMIT) return "unreachable";
  if (!result) return "unchecked";
  return result === "reachable" ? "reachable" : "review";
}

export interface RingSite {
  handle: string;
  url: string;
  status: WebringStatus;
  checkedAt?: string;
  profile?: PublicTeamMember;
}

export function reachableSites(sites: RingSite[]) {
  return sites.filter((site) => site.status === "reachable");
}

export function neighborStep(
  sites: readonly Pick<RingSite, "status">[],
  from: number,
  direction: 1 | -1,
) {
  for (let distance = 1; distance <= sites.length; distance++) {
    const step = distance * direction;
    if (
      sites[(from + step + sites.length) % sites.length].status !==
      "unreachable"
    )
      return step;
  }
  return 0;
}

export function siteName(site: RingSite) {
  return site.profile
    ? getDisplayName(site.profile.name, site.profile.pizza_count)
    : site.handle;
}

export function stopNumber(index: number) {
  return String(index + 1).padStart(2, "0");
}
