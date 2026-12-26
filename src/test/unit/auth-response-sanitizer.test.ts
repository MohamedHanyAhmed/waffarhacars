import { describe, it, expect } from "vitest";
import { sanitizeAuthResponse } from "@/lib/auth-response-sanitizer";

describe("sanitizeAuthResponse Unit Test Suite", () => {
  it("sanitizes token and session.token on exact /api/auth/sign-in/email endpoint", async () => {
    const rawData = {
      token: "secret-session-token-12345",
      user: { id: "user-uuid", email: "user@example.com" },
      session: {
        id: "session-uuid",
        token: "secret-session-token-12345",
        userId: "user-uuid",
      },
    };
    const bodyStr = JSON.stringify(rawData);
    const headers = new Headers();
    headers.set("Content-Type", "application/json");
    headers.set("Content-Length", String(Buffer.byteLength(bodyStr, "utf-8")));
    headers.append(
      "Set-Cookie",
      "better-auth.session_token=secret-session-token-12345; Path=/; HttpOnly"
    );

    const req = { url: "http://localhost:3000/api/auth/sign-in/email" };
    const upstreamRes = new Response(bodyStr, {
      status: 200,
      headers,
    });

    const sanitizedRes = await sanitizeAuthResponse(req, upstreamRes);
    expect(sanitizedRes.status).toBe(200);

    // Body tokens removed
    const body = await sanitizedRes.json();
    expect(body.token).toBeUndefined();
    expect(body.session.token).toBeUndefined();
    expect(body.user.email).toBe("user@example.com");

    // Stale Content-Length recalculated
    const expectedLength = Buffer.byteLength(JSON.stringify(body), "utf-8");
    expect(sanitizedRes.headers.get("Content-Length")).toBe(String(expectedLength));
    expect(sanitizedRes.headers.get("Content-Length")).not.toBe(headers.get("Content-Length"));

    // Set-Cookie preserved
    const setCookie = sanitizedRes.headers.get("Set-Cookie");
    expect(setCookie).toContain("better-auth.session_token=secret-session-token-12345");
    expect(setCookie).toContain("HttpOnly");
  });

  it("sanitizes session.token on /get-session, not only on sign-in", async () => {
    const rawData = {
      user: { id: "user-uuid" },
      session: { token: "active-session-token", id: "session-uuid" },
    };
    const upstreamRes = new Response(JSON.stringify(rawData), {
      status: 200,
      headers: { "Content-Type": "application/json" },
    });

    const req = { url: "http://localhost:3000/api/auth/get-session?next=/sign-in" };
    const sanitizedRes = await sanitizeAuthResponse(req, upstreamRes);

    const body = await sanitizedRes.json();
    expect(body.session.token).toBeUndefined();
    // Everything else survives
    expect(body.session.id).toBe("session-uuid");
    expect(body.user.id).toBe("user-uuid");
  });

  it("sanitizes a nested token on two-factor verification responses", async () => {
    const rawData = {
      token: "top-level-token",
      user: { id: "user-uuid" },
      data: { session: { token: "nested-token", expiresAt: "2027-01-01T00:00:00.000Z" } },
    };
    const upstreamRes = new Response(JSON.stringify(rawData), {
      status: 200,
      headers: { "Content-Type": "application/json" },
    });

    const req = { url: "http://localhost:3000/api/auth/two-factor/verify-totp" };
    const sanitizedRes = await sanitizeAuthResponse(req, upstreamRes);

    const body = await sanitizedRes.json();
    expect(body.token).toBeUndefined();
    expect(body.data.session.token).toBeUndefined();
    expect(body.data.session.expiresAt).toBe("2027-01-01T00:00:00.000Z");
  });

  it("preserves enrollment material that the UI legitimately needs", async () => {
    const rawData = {
      totpURI: "otpauth://totp/WaffarhaCars:staff?secret=ABC123",
      backupCodes: ["code-1", "code-2"],
      session: { token: "active-session-token" },
    };
    const upstreamRes = new Response(JSON.stringify(rawData), {
      status: 200,
      headers: { "Content-Type": "application/json" },
    });

    const req = { url: "http://localhost:3000/api/auth/two-factor/enable" };
    const sanitizedRes = await sanitizeAuthResponse(req, upstreamRes);

    const body = await sanitizedRes.json();
    expect(body.session.token).toBeUndefined();
    expect(body.totpURI).toBe("otpauth://totp/WaffarhaCars:staff?secret=ABC123");
    expect(body.backupCodes).toEqual(["code-1", "code-2"]);
  });

  it("leaves a non-Better-Auth path completely untouched without consuming body", async () => {
    const rawData = {
      offer: { id: "offer-uuid" },
      token: "not-a-session-token",
    };
    const upstreamRes = new Response(JSON.stringify(rawData), {
      status: 200,
      headers: { "Content-Type": "application/json" },
    });

    const req = { url: "http://localhost:3000/api/v1/offers/offer-uuid" };
    const sanitizedRes = await sanitizeAuthResponse(req, upstreamRes);

    // Must be the exact same response object (not reconstructed or consumed)
    expect(sanitizedRes).toBe(upstreamRes);
    expect(sanitizedRes.bodyUsed).toBe(false);

    const body = await sanitizedRes.json();
    expect(body.token).toBe("not-a-session-token");
  });

  it("leaves a Better Auth response without any token untouched without consuming body", async () => {
    const upstreamRes = new Response(JSON.stringify({ ok: true }), {
      status: 200,
      headers: { "Content-Type": "application/json" },
    });

    const req = { url: "http://localhost:3000/api/auth/ok" };
    const sanitizedRes = await sanitizeAuthResponse(req, upstreamRes);

    expect(sanitizedRes.bodyUsed).toBe(false);
    expect(await sanitizedRes.json()).toEqual({ ok: true });
  });

  it("leaves JSON error response (e.g. 401 / 403) untouched without consuming body", async () => {
    const errorData = {
      error: "INVALID_CREDENTIALS",
      message: "Invalid email or password",
    };
    const upstreamRes = new Response(JSON.stringify(errorData), {
      status: 401,
      headers: { "Content-Type": "application/json" },
    });

    const req = { url: "http://localhost:3000/api/auth/sign-in/email" };
    const sanitizedRes = await sanitizeAuthResponse(req, upstreamRes);

    expect(sanitizedRes).toBe(upstreamRes);
    expect(sanitizedRes.bodyUsed).toBe(false);
  });

  it("leaves non-JSON response untouched without consuming body", async () => {
    const upstreamRes = new Response("OK", {
      status: 200,
      headers: { "Content-Type": "text/plain" },
    });

    const req = { url: "http://localhost:3000/api/auth/sign-in/email" };
    const sanitizedRes = await sanitizeAuthResponse(req, upstreamRes);

    expect(sanitizedRes).toBe(upstreamRes);
    expect(sanitizedRes.bodyUsed).toBe(false);
  });

  it("preserves multiple Set-Cookie headers on sanitized response", async () => {
    const rawData = { token: "token-1", user: { id: "1" } };
    const upstreamRes = new Response(JSON.stringify(rawData), {
      status: 200,
      headers: {
        "Content-Type": "application/json",
      },
    });
    upstreamRes.headers.append("Set-Cookie", "cookie1=val1; Path=/; HttpOnly");
    upstreamRes.headers.append("Set-Cookie", "cookie2=val2; Path=/; Secure");

    const req = { url: "http://localhost:3000/api/auth/sign-in/email" };
    const sanitizedRes = await sanitizeAuthResponse(req, upstreamRes);

    const getSetCookie = sanitizedRes.headers.getSetCookie?.();
    if (getSetCookie) {
      expect(getSetCookie.length).toBe(2);
      expect(getSetCookie[0]).toContain("cookie1=val1");
      expect(getSetCookie[1]).toContain("cookie2=val2");
    } else {
      const cookieHeader = sanitizedRes.headers.get("Set-Cookie") || "";
      expect(cookieHeader).toContain("cookie1=val1");
      expect(cookieHeader).toContain("cookie2=val2");
    }
  });
});
