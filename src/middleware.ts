import { NextResponse, type NextRequest } from "next/server";
import {
  PRODUCTION_ROOT_REDIRECT,
  SHOWCASE_ROOT_PATH,
  isShowcaseEnabled,
  isShowcaseOnlyPath,
} from "@/lib/showcase-routes";

/**
 * Blocks showcase-only surfaces when APP_RUNTIME_PROFILE is "production".
 *
 * The showcase pages run entirely on client-side demo state with no authentication,
 * and some of them shadow real staff surfaces (see src/lib/showcase-routes.ts).
 * Serving them from a production deployment lets anyone walk a fake approval or
 * check-in flow, and lets an operator act in the wrong one by mistake.
 *
 * "/" redirects to the real discovery surface so a production deployment still has
 * a working landing page; every other showcase path is rewritten to the 404 surface.
 */
export function middleware(req: NextRequest): NextResponse {
  if (isShowcaseEnabled()) {
    return NextResponse.next();
  }

  const { pathname } = req.nextUrl;

  if (!isShowcaseOnlyPath(pathname)) {
    return NextResponse.next();
  }

  if (pathname === SHOWCASE_ROOT_PATH) {
    const target = req.nextUrl.clone();
    target.pathname = PRODUCTION_ROOT_REDIRECT;
    target.search = "";
    return NextResponse.redirect(target);
  }

  // Rewrite rather than redirect: the path must look absent, not relocated.
  const notFound = req.nextUrl.clone();
  notFound.pathname = "/_not-found";
  notFound.search = "";
  return NextResponse.rewrite(notFound, { status: 404 });
}

export const config = {
  /**
   * Skip Next internals, the API surface (its routes do their own authorization and
   * must keep returning their RFC 7807 bodies) and static assets.
   */
  matcher: [
    "/((?!api|_next/static|_next/image|favicon.ico|.*\\.(?:png|jpg|jpeg|gif|webp|svg)$).*)",
  ],
};
