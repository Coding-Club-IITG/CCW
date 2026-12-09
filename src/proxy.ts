import { NextRequest, NextResponse } from "next/server";

import { auth } from "@/lib/auth/server";

export async function proxy(request: NextRequest) {
  const { pathname } = request.nextUrl;
  if (pathname === "/interviews" || pathname.startsWith("/interviews/"))
    return NextResponse.next();
  const session = await auth.api.getSession({
    headers: request.headers,
  });

  const isProtectedRoute =
    pathname.startsWith("/internal") || pathname.startsWith("/admin");

  // If no session, send to home
  if (isProtectedRoute && !session)
    return NextResponse.redirect(new URL("/", request.url));

  // Redirect members
  if (
    pathname === "/" &&
    session &&
    !request.nextUrl.searchParams.has("error")
  ) {
    const viewMode = request.cookies.get("viewMode")?.value;
    if (viewMode !== "public") {
      return NextResponse.redirect(new URL("/internal/dashboard", request.url));
    }
  }

  return NextResponse.next();
}

export const config = {
  matcher: ["/((?!api|_next/static|_next/image|favicon.ico).*)"],
};
