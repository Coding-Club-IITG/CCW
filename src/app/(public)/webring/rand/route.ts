import { redirectSite } from "@/lib/webring/redirect";

export function GET(request: Request) {
  return redirectSite(request);
}
