import { redirectSite } from "@/lib/webring/redirect";

export async function GET(
  request: Request,
  { params }: { params: Promise<{ handle: string }> },
) {
  return redirectSite(request, {
    handle: (await params).handle,
    direction: -1,
  });
}
