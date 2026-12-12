import { lookup } from "node:dns";
import http from "node:http";
import https from "node:https";
import type { LookupFunction } from "node:net";

import type { WebringCheck } from "@/lib/constants";
import { publicAddress, publicWebsite } from "@/lib/webring/website";

// Filter the actual socket lookup, without a second DNS resolution
export const publicLookup: LookupFunction = (host, options, callback) => {
  lookup(host, { all: true }, (error, addresses) => {
    if (error) return callback(error, "", 0);
    const safe = addresses.filter(({ address }) => publicAddress(address));
    if (!safe.length)
      return callback(
        Object.assign(new Error("Non-public host"), { code: "UNSAFE" }),
        "",
        0,
      );
    if (options.all) callback(null, safe);
    else callback(null, safe[0].address, safe[0].family);
  });
};

function getHeaders(url: URL, signal: AbortSignal) {
  return new Promise<{ status: number; location?: string }>(
    (resolve, reject) => {
      const transport = url.protocol === "https:" ? https : http;
      const request = transport.get(
        url,
        {
          agent: false,
          lookup: publicLookup,
          signal,
          maxHeaderSize: 16384,
          headers: {
            "User-Agent": "CodingClubIITG-Webring/1.0",
            Accept: "text/html",
          },
        },
        (response) => {
          // Reachability only
          response.destroy();
          resolve({
            status: response.statusCode ?? 0,
            location: response.headers.location,
          });
        },
      );
      request.on("error", reject);
    },
  );
}

export async function checkWebsite(input: string): Promise<WebringCheck> {
  const signal = AbortSignal.timeout(10000);
  let url = URL.parse(input);
  try {
    for (let hop = 0; hop <= 5; hop++) {
      if (!url || !publicWebsite(url.href)) return "unsafe";
      const { status, location } = await getHeaders(url, signal);
      if ([301, 302, 303, 307, 308].includes(status) && location) {
        url = URL.parse(location, url);
        continue;
      }
      if ([401, 403, 407, 429, 451].includes(status)) return "blocked";
      return status >= 200 && status < 300 ? "reachable" : "http";
    }
    return "http";
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code ?? "";
    if (code === "UNSAFE") return "unsafe";
    if (signal.aborted || code === "ETIMEDOUT") return "timeout";
    if (
      [
        "ENOTFOUND",
        "ECONNREFUSED",
        "ECONNRESET",
        "CERT_HAS_EXPIRED",
        "ERR_TLS_CERT_ALTNAME_INVALID",
      ].includes(code)
    )
      return "network";
    return "error";
  }
}
