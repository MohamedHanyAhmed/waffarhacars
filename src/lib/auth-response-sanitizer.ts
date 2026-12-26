/**
 * Specialized response sanitizer for browser-facing Better Auth responses.
 *
 * Session tokens reach the browser as HttpOnly cookies. Any copy of one in a JSON
 * body is readable by scripts on the page, so it is stripped before the response
 * leaves the catch-all handler.
 *
 * Requirements:
 * 1. Applies to every Better Auth path under `/api/auth/`, not one endpoint.
 *    Sign-in is not the only response that can carry a session token: two-factor
 *    verification, backup-code verification, sign-up and session reads can too,
 *    and a plugin or upgrade can add more.
 * 2. Applies only to successful (2xx) JSON responses.
 * 3. Returns all unrelated responses without consuming their bodies.
 * 4. When modifying the body, deletes every `token` member at any depth,
 *    recalculates Content-Length, and preserves all other headers including
 *    Set-Cookie.
 *
 * Only members named exactly `token` are removed. Enrollment material the UI
 * legitimately needs — `totpURI`, `backupCodes` — is deliberately left intact.
 */

const MAX_SANITIZE_DEPTH = 8;

type JsonRecord = Record<string, unknown>;

/**
 * Removes every `token` member from a JSON value, returning whether anything changed.
 * Bounded in depth so a hostile or pathological structure cannot exhaust the stack.
 */
function stripTokens(value: unknown, depth = 0): { value: unknown; modified: boolean } {
  if (depth >= MAX_SANITIZE_DEPTH || value === null || typeof value !== "object") {
    return { value, modified: false };
  }

  if (Array.isArray(value)) {
    let modified = false;
    const next = value.map((entry) => {
      const result = stripTokens(entry, depth + 1);
      modified = modified || result.modified;
      return result.value;
    });
    return { value: modified ? next : value, modified };
  }

  const source = value as JsonRecord;
  const next: JsonRecord = {};
  let modified = false;

  for (const [key, entry] of Object.entries(source)) {
    if (key === "token") {
      modified = true;
      continue;
    }
    const result = stripTokens(entry, depth + 1);
    modified = modified || result.modified;
    next[key] = result.value;
  }

  return { value: modified ? next : value, modified };
}

export async function sanitizeAuthResponse(req: { url: string }, res: Response): Promise<Response> {
  let pathname = "";
  try {
    const url = new URL(req.url, "http://localhost");
    // Collapse duplicate slashes so "/api//auth/x" cannot slip past the prefix test.
    pathname = url.pathname.replace(/\/+/g, "/").toLowerCase();
  } catch {
    return res;
  }

  // Every Better Auth path, not a single endpoint.
  if (pathname !== "/api/auth" && !pathname.startsWith("/api/auth/")) {
    return res;
  }

  // Only sanitize successful responses (2xx)
  if (!res.ok) {
    return res;
  }

  // Only sanitize JSON responses
  const contentType = res.headers.get("content-type") || "";
  if (!contentType.toLowerCase().includes("application/json")) {
    return res;
  }

  // Consume and inspect JSON body
  const rawText = await res.text();
  let data: unknown;
  try {
    data = JSON.parse(rawText);
  } catch {
    return new Response(rawText, {
      status: res.status,
      statusText: res.statusText,
      headers: res.headers,
    });
  }

  if (!data || typeof data !== "object") {
    return new Response(rawText, {
      status: res.status,
      statusText: res.statusText,
      headers: res.headers,
    });
  }

  const { value: sanitizedBody, modified } = stripTokens(data);

  if (!modified) {
    return new Response(rawText, {
      status: res.status,
      statusText: res.statusText,
      headers: res.headers,
    });
  }

  const serialized = JSON.stringify(sanitizedBody);

  // Clone headers and preserve all cookies and metadata
  const newHeaders = new Headers(res.headers);

  // Remove stale representation headers
  newHeaders.delete("content-length");
  newHeaders.delete("content-encoding");

  // Recalculate exact Content-Length in bytes
  newHeaders.set("Content-Length", String(Buffer.byteLength(serialized, "utf-8")));

  if (!newHeaders.has("Cache-Control")) {
    newHeaders.set("Cache-Control", "no-store");
  }

  return new Response(serialized, {
    status: res.status,
    statusText: res.statusText,
    headers: newHeaders,
  });
}
