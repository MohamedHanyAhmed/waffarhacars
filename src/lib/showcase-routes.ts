/**
 * Authoritative manifest of showcase-only surfaces.
 *
 * These routes render the client-side demo (`DemoStateContext` + `src/domain/*`),
 * not the database-backed application. They carry no authentication and no
 * server-side authorization, and a visitor can walk a complete fake reservation,
 * check-in and approval flow in them.
 *
 * Several of them also shadow a real authenticated surface:
 *   /sales/new-offer     -> /staff/offers/new
 *   /ops/approvals       -> /staff/ops/queue
 *   /provider/check-in   -> /provider/terminal
 *   /provider/complete   -> /provider/terminal
 *
 * They must therefore be unreachable whenever APP_RUNTIME_PROFILE is "production".
 *
 * Pure module: no server-only or environment imports, so the Edge middleware can
 * use it alongside the Node runtime.
 */

/**
 * Showcase route prefixes. A path matches when it equals one or starts with one + "/".
 *
 * The workshop demo pages are listed one by one because "/provider" also holds the real,
 * authenticated /provider/terminal and /provider/statements. Add any new demo page here.
 */
export const SHOWCASE_ROUTE_PREFIXES = [
  "/results",
  "/offers",
  "/reserve",
  "/my-reservations",
  "/provider/check-in",
  "/provider/complete",
  "/sales",
  "/ops",
] as const;

/** The showcase landing page, handled separately because "/" has no prefix form. */
export const SHOWCASE_ROOT_PATH = "/";

/** Where "/" sends visitors when the showcase is disabled: the real discovery surface. */
export const PRODUCTION_ROOT_REDIRECT = "/customer/offers";

/**
 * True when the pathname belongs to a showcase-only surface.
 * Matches on exact path or path-segment boundary, never on a bare string prefix,
 * so a future "/salesforce-webhook" is not caught by "/sales".
 */
export function isShowcaseOnlyPath(pathname: string): boolean {
  if (pathname === SHOWCASE_ROOT_PATH) {
    return true;
  }
  return SHOWCASE_ROUTE_PREFIXES.some(
    (prefix) => pathname === prefix || pathname.startsWith(`${prefix}/`)
  );
}

/**
 * Whether the showcase surface is enabled for this runtime profile.
 * Reads the raw variable rather than the validated env module so that the Edge
 * middleware, which cannot import server-only code, shares one decision with the
 * Node runtime. Anything other than an explicit "production" keeps the showcase on,
 * matching the fail-safe direction of APP_RUNTIME_PROFILE's own default-less schema.
 */
export function isShowcaseEnabled(
  profile: string | undefined = process.env.APP_RUNTIME_PROFILE
): boolean {
  return profile !== "production";
}
