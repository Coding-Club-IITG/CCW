import { randomInt } from "node:crypto";

import { boundaryErrorResponse } from "@/lib/api/result.server";
import { roster } from "@/lib/webring/queries";
import { neighborStep, reachableSites } from "@/lib/webring/ring";

export async function redirectSite(
  request: Request,
  route?: { handle: string; direction: 1 | -1 },
) {
  try {
    const sites = await roster();
    let target = "/webring";
    let url: string | undefined;
    if (route) {
      const index = sites.findIndex((site) => site.handle === route.handle);
      if (index === -1) target += "?missing=1";
      else {
        const step = neighborStep(sites, index, route.direction);
        if (step) url = sites[(index + step + sites.length) % sites.length].url;
      }
    } else {
      const available =
        new URL(request.url).searchParams.get("reachable") === "1"
          ? reachableSites(sites)
          : sites.filter((site) => site.status !== "unreachable");
      if (available.length) url = available[randomInt(available.length)].url;
    }
    return new Response(null, {
      status: 307,
      headers: {
        Location: url ? new URL(url).href : target,
        "Cache-Control": "no-store",
      },
    });
  } catch (error) {
    return boundaryErrorResponse("webring.redirect", error, request);
  }
}
