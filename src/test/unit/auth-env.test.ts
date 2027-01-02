import { describe, it, expect } from "vitest";
import { validateServerEnv, resetServerEnvCache } from "@/lib/env";
import { getOtpDispatchTimeoutMs } from "@/lib/otp/challenge-service";

const VALID_POSTGRES_URL = "postgresql://test_user:test_password@localhost:5432/waffarhacars_test";
const VALID_DEV_SECRET = "dev-secret-at-least-32-chars-long-with-entropy-12345";
const VALID_PROD_SECRET = "prod-high-entropy-secret-at-least-32-chars-random-string-98765";
const VALID_PEPPER_SECRET = "dev-pepper-secret-at-least-32-chars-long-with-entropy-12345";
const VALID_ALIAS_KEY = "dev-alias-key-at-least-32-chars-long-with-entropy-12345";
const VALID_LOOKUP_KEY = "dev-lookup-key-at-least-32-chars-long-with-entropy-12345";
const VALID_STAFF_LOGIN_KEY = "dev-staff-login-key-at-least-32-chars-long-with-entropy-12345";
const VALID_PROD_PEPPER = "prod-pepper-secret-at-least-32-chars-random-string-54321";
const VALID_PROD_ALIAS = "prod-alias-key-at-least-32-chars-random-string-54321";
const VALID_PROD_LOOKUP = "prod-lookup-key-at-least-32-chars-random-string-54321";
const VALID_PROD_STAFF_LOGIN = "prod-staff-login-key-at-least-32-chars-random-string-54321";
const VALID_PASS_SECRET = "dev-pass-secret-at-least-32-chars-long-with-entropy-12345";
const VALID_PROD_PASS = "prod-pass-secret-at-least-32-chars-random-string-54321";
const VALID_PIN_SECRET = "dev-pin-secret-at-least-32-chars-long-with-entropy-67890";
const VALID_PROD_PIN = "prod-pin-secret-at-least-32-chars-random-string-09876";

describe("Server Auth Environment Validation", () => {
  it("succeeds in showcase demo mode without auth variables", () => {
    const env = validateServerEnv({
      APP_RUNTIME_PROFILE: "showcase",
      APP_DATA_BACKEND: "demo",
    });
    expect(env.APP_RUNTIME_PROFILE).toBe("showcase");
    expect(env.APP_DATA_BACKEND).toBe("demo");
    expect(env.BETTER_AUTH_SECRET).toBeUndefined();
    expect(env.BETTER_AUTH_URL).toBeUndefined();
    expect(env.OFFER_EVIDENCE_PACKET_REPOSITORY_READY).toBe(false);
  });

  it("enables offer approval only for the exact true repository-ready setting", () => {
    const base = {
      APP_RUNTIME_PROFILE: "showcase",
      APP_DATA_BACKEND: "demo",
    };
    expect(
      validateServerEnv({ ...base, OFFER_EVIDENCE_PACKET_REPOSITORY_READY: "true" })
        .OFFER_EVIDENCE_PACKET_REPOSITORY_READY
    ).toBe(true);
    expect(
      validateServerEnv({ ...base, OFFER_EVIDENCE_PACKET_REPOSITORY_READY: "false" })
        .OFFER_EVIDENCE_PACKET_REPOSITORY_READY
    ).toBe(false);
    expect(() =>
      validateServerEnv({ ...base, OFFER_EVIDENCE_PACKET_REPOSITORY_READY: "yes" })
    ).toThrow("Configuration error: Invalid server environment configuration.");
  });

  it("succeeds in showcase postgres mode with valid localhost HTTP url, secret, and independent keys", () => {
    const env = validateServerEnv({
      APP_RUNTIME_PROFILE: "showcase",
      APP_DATA_BACKEND: "postgres",
      DATABASE_URL: VALID_POSTGRES_URL,
      BETTER_AUTH_SECRET: VALID_DEV_SECRET,
      BETTER_AUTH_URL: "http://localhost:3000",
      OTP_PEPPER_SECRET: VALID_PEPPER_SECRET,
      PHONE_ALIAS_HMAC_KEY: VALID_ALIAS_KEY,
      PHONE_LOOKUP_HMAC_KEY: VALID_LOOKUP_KEY,
      STAFF_LOGIN_HMAC_KEY: VALID_STAFF_LOGIN_KEY,
      PASS_HMAC_SECRET: VALID_PASS_SECRET,
      PIN_HMAC_SECRET: VALID_PIN_SECRET,
      OTP_SMS_PROVIDER: "test",
    });
    expect(env.BETTER_AUTH_URL).toBe("http://localhost:3000");
    expect(env.AUTH_TRUSTED_ORIGINS).toEqual(["http://localhost:3000"]);
    expect(env.OTP_PEPPER_SECRET).toBe(VALID_PEPPER_SECRET);
    expect(env.PHONE_ALIAS_HMAC_KEY).toBe(VALID_ALIAS_KEY);
    expect(env.PHONE_LOOKUP_HMAC_KEY).toBe(VALID_LOOKUP_KEY);
    expect(env.STAFF_LOGIN_HMAC_KEY).toBe(VALID_STAFF_LOGIN_KEY);
  });

  it("fails in production postgres mode when no implemented SMS provider is configured", () => {
    expect(() =>
      validateServerEnv({
        APP_RUNTIME_PROFILE: "production",
        APP_DATA_BACKEND: "postgres",
        DATABASE_URL: VALID_POSTGRES_URL,
        BETTER_AUTH_SECRET: VALID_PROD_SECRET,
        BETTER_AUTH_URL: "https://waffarhacars.com",
        OTP_PEPPER_SECRET: VALID_PROD_PEPPER,
        PHONE_ALIAS_HMAC_KEY: VALID_PROD_ALIAS,
        PHONE_LOOKUP_HMAC_KEY: VALID_PROD_LOOKUP,
        STAFF_LOGIN_HMAC_KEY: VALID_PROD_STAFF_LOGIN,
        PASS_HMAC_SECRET: VALID_PROD_PASS,
        PIN_HMAC_SECRET: VALID_PROD_PIN,
        // Required in production, and checked before the SMS gate.
        TRUSTED_PROXY_HOPS: "1",
      })
    ).toThrow(
      "Configuration error: Production runtime requires an active, implemented SMS aggregator."
    );
  });

  it("fails in production when OTP_SMS_PROVIDER is set to test, dev_capture, or egyptian_gateway", () => {
    for (const provider of ["test", "dev_capture", "egyptian_gateway"] as const) {
      expect(() =>
        validateServerEnv({
          APP_RUNTIME_PROFILE: "production",
          APP_DATA_BACKEND: "postgres",
          DATABASE_URL: VALID_POSTGRES_URL,
          BETTER_AUTH_SECRET: VALID_PROD_SECRET,
          BETTER_AUTH_URL: "https://waffarhacars.com",
          OTP_PEPPER_SECRET: VALID_PROD_PEPPER,
          PHONE_ALIAS_HMAC_KEY: VALID_PROD_ALIAS,
          PHONE_LOOKUP_HMAC_KEY: VALID_PROD_LOOKUP,
          STAFF_LOGIN_HMAC_KEY: VALID_PROD_STAFF_LOGIN,
          PASS_HMAC_SECRET: VALID_PROD_PASS,
          PIN_HMAC_SECRET: VALID_PROD_PIN,
          OTP_SMS_PROVIDER: provider,
          // Required in production, and checked before the SMS gate.
          TRUSTED_PROXY_HOPS: "1",
        })
      ).toThrow(
        "Configuration error: Production runtime requires an active, implemented SMS aggregator."
      );
    }
  });

  it("fails when OTP_PEPPER_SECRET is missing under postgres backend", () => {
    expect(() =>
      validateServerEnv({
        APP_RUNTIME_PROFILE: "showcase",
        APP_DATA_BACKEND: "postgres",
        DATABASE_URL: VALID_POSTGRES_URL,
        BETTER_AUTH_SECRET: VALID_DEV_SECRET,
        BETTER_AUTH_URL: "http://localhost:3000",
        PHONE_ALIAS_HMAC_KEY: VALID_ALIAS_KEY,
        PHONE_LOOKUP_HMAC_KEY: VALID_LOOKUP_KEY,
        STAFF_LOGIN_HMAC_KEY: VALID_STAFF_LOGIN_KEY,
        PASS_HMAC_SECRET: VALID_PASS_SECRET,
        PIN_HMAC_SECRET: VALID_PIN_SECRET,
      })
    ).toThrow("Configuration error: OTP_PEPPER_SECRET is required when using postgres backend.");
  });

  it("fails when PHONE_ALIAS_HMAC_KEY is missing under postgres backend", () => {
    expect(() =>
      validateServerEnv({
        APP_RUNTIME_PROFILE: "showcase",
        APP_DATA_BACKEND: "postgres",
        DATABASE_URL: VALID_POSTGRES_URL,
        BETTER_AUTH_SECRET: VALID_DEV_SECRET,
        BETTER_AUTH_URL: "http://localhost:3000",
        OTP_PEPPER_SECRET: VALID_PEPPER_SECRET,
        PHONE_LOOKUP_HMAC_KEY: VALID_LOOKUP_KEY,
        STAFF_LOGIN_HMAC_KEY: VALID_STAFF_LOGIN_KEY,
        PASS_HMAC_SECRET: VALID_PASS_SECRET,
        PIN_HMAC_SECRET: VALID_PIN_SECRET,
      })
    ).toThrow("Configuration error: PHONE_ALIAS_HMAC_KEY is required when using postgres backend.");
  });

  it("fails when PHONE_LOOKUP_HMAC_KEY is missing under postgres backend", () => {
    expect(() =>
      validateServerEnv({
        APP_RUNTIME_PROFILE: "showcase",
        APP_DATA_BACKEND: "postgres",
        DATABASE_URL: VALID_POSTGRES_URL,
        BETTER_AUTH_SECRET: VALID_DEV_SECRET,
        BETTER_AUTH_URL: "http://localhost:3000",
        OTP_PEPPER_SECRET: VALID_PEPPER_SECRET,
        PHONE_ALIAS_HMAC_KEY: VALID_ALIAS_KEY,
        STAFF_LOGIN_HMAC_KEY: VALID_STAFF_LOGIN_KEY,
        PASS_HMAC_SECRET: VALID_PASS_SECRET,
        PIN_HMAC_SECRET: VALID_PIN_SECRET,
      })
    ).toThrow(
      "Configuration error: PHONE_LOOKUP_HMAC_KEY is required when using postgres backend."
    );
  });

  it("fails when STAFF_LOGIN_HMAC_KEY is missing under postgres backend", () => {
    expect(() =>
      validateServerEnv({
        APP_RUNTIME_PROFILE: "showcase",
        APP_DATA_BACKEND: "postgres",
        DATABASE_URL: VALID_POSTGRES_URL,
        BETTER_AUTH_SECRET: VALID_DEV_SECRET,
        BETTER_AUTH_URL: "http://localhost:3000",
        OTP_PEPPER_SECRET: VALID_PEPPER_SECRET,
        PHONE_ALIAS_HMAC_KEY: VALID_ALIAS_KEY,
        PHONE_LOOKUP_HMAC_KEY: VALID_LOOKUP_KEY,
      })
    ).toThrow("Configuration error: STAFF_LOGIN_HMAC_KEY is required when using postgres backend.");
  });

  it("fails when PASS_HMAC_SECRET is missing under postgres backend", () => {
    // Without it no check-in pass can be issued, so a reservation would confirm with no
    // way for the customer to prove arrival.
    expect(() =>
      validateServerEnv({
        APP_RUNTIME_PROFILE: "showcase",
        APP_DATA_BACKEND: "postgres",
        DATABASE_URL: VALID_POSTGRES_URL,
        BETTER_AUTH_SECRET: VALID_DEV_SECRET,
        BETTER_AUTH_URL: "http://localhost:3000",
        OTP_PEPPER_SECRET: VALID_PEPPER_SECRET,
        PHONE_ALIAS_HMAC_KEY: VALID_ALIAS_KEY,
        PHONE_LOOKUP_HMAC_KEY: VALID_LOOKUP_KEY,
        STAFF_LOGIN_HMAC_KEY: VALID_STAFF_LOGIN_KEY,
      })
    ).toThrow("Configuration error: PASS_HMAC_SECRET is required when using postgres backend.");
  });

  it("fails when PASS_HMAC_SECRET duplicates another secret", () => {
    // Sharing a key across domains would let a digest from one context be replayed in
    // another; the pass secret must stand alone like the rest.
    expect(() =>
      validateServerEnv({
        APP_RUNTIME_PROFILE: "showcase",
        APP_DATA_BACKEND: "postgres",
        DATABASE_URL: VALID_POSTGRES_URL,
        BETTER_AUTH_SECRET: VALID_DEV_SECRET,
        BETTER_AUTH_URL: "http://localhost:3000",
        OTP_PEPPER_SECRET: VALID_PEPPER_SECRET,
        PHONE_ALIAS_HMAC_KEY: VALID_ALIAS_KEY,
        PHONE_LOOKUP_HMAC_KEY: VALID_LOOKUP_KEY,
        STAFF_LOGIN_HMAC_KEY: VALID_STAFF_LOGIN_KEY,
        PASS_HMAC_SECRET: VALID_PEPPER_SECRET,
        PIN_HMAC_SECRET: VALID_PIN_SECRET,
      })
    ).toThrow(
      "Configuration error: BETTER_AUTH_SECRET, OTP_PEPPER_SECRET, PHONE_ALIAS_HMAC_KEY, PHONE_LOOKUP_HMAC_KEY, STAFF_LOGIN_HMAC_KEY, PASS_HMAC_SECRET, and PIN_HMAC_SECRET must all be mutually distinct."
    );
  });

  it("holds the credential secrets to the same strength rules as every other key", () => {
    const base = {
      APP_RUNTIME_PROFILE: "showcase" as const,
      APP_DATA_BACKEND: "postgres" as const,
      DATABASE_URL: VALID_POSTGRES_URL,
      BETTER_AUTH_SECRET: VALID_DEV_SECRET,
      BETTER_AUTH_URL: "http://localhost:3000",
      OTP_PEPPER_SECRET: VALID_PEPPER_SECRET,
      PHONE_ALIAS_HMAC_KEY: VALID_ALIAS_KEY,
      PHONE_LOOKUP_HMAC_KEY: VALID_LOOKUP_KEY,
      STAFF_LOGIN_HMAC_KEY: VALID_STAFF_LOGIN_KEY,
      PASS_HMAC_SECRET: VALID_PASS_SECRET,
      PIN_HMAC_SECRET: VALID_PIN_SECRET,
    };
    expect(() => validateServerEnv({ ...base, PASS_HMAC_SECRET: "too-short" })).toThrow(
      "Configuration error: PASS_HMAC_SECRET must be at least 32 characters."
    );
    expect(() =>
      validateServerEnv({ ...base, PASS_HMAC_SECRET: "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa" })
    ).toThrow("Configuration error: PASS_HMAC_SECRET must have sufficient entropy.");
    // The code that guards completion signs real receivables, so it is held to exactly the
    // same bar as the pass secret rather than being treated as a lesser key.
    expect(() => validateServerEnv({ ...base, PIN_HMAC_SECRET: "too-short" })).toThrow(
      "Configuration error: PIN_HMAC_SECRET must be at least 32 characters."
    );
    expect(() =>
      validateServerEnv({ ...base, PIN_HMAC_SECRET: "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa" })
    ).toThrow("Configuration error: PIN_HMAC_SECRET must have sufficient entropy.");
  });

  it("fails when PIN_HMAC_SECRET is missing under postgres backend", () => {
    expect(() =>
      validateServerEnv({
        APP_RUNTIME_PROFILE: "showcase",
        APP_DATA_BACKEND: "postgres",
        DATABASE_URL: VALID_POSTGRES_URL,
        BETTER_AUTH_SECRET: VALID_DEV_SECRET,
        BETTER_AUTH_URL: "http://localhost:3000",
        OTP_PEPPER_SECRET: VALID_PEPPER_SECRET,
        PHONE_ALIAS_HMAC_KEY: VALID_ALIAS_KEY,
        PHONE_LOOKUP_HMAC_KEY: VALID_LOOKUP_KEY,
        STAFF_LOGIN_HMAC_KEY: VALID_STAFF_LOGIN_KEY,
        PASS_HMAC_SECRET: VALID_PASS_SECRET,
      })
    ).toThrow("Configuration error: PIN_HMAC_SECRET is required when using postgres backend.");
  });

  it("fails when PIN_HMAC_SECRET duplicates the pass secret", () => {
    // Reusing one key for both credentials would mean a leak of the scanner secret also
    // forges completions, which is the whole reason they are separate.
    expect(() =>
      validateServerEnv({
        APP_RUNTIME_PROFILE: "showcase",
        APP_DATA_BACKEND: "postgres",
        DATABASE_URL: VALID_POSTGRES_URL,
        BETTER_AUTH_SECRET: VALID_DEV_SECRET,
        BETTER_AUTH_URL: "http://localhost:3000",
        OTP_PEPPER_SECRET: VALID_PEPPER_SECRET,
        PHONE_ALIAS_HMAC_KEY: VALID_ALIAS_KEY,
        PHONE_LOOKUP_HMAC_KEY: VALID_LOOKUP_KEY,
        STAFF_LOGIN_HMAC_KEY: VALID_STAFF_LOGIN_KEY,
        PASS_HMAC_SECRET: VALID_PASS_SECRET,
        PIN_HMAC_SECRET: VALID_PASS_SECRET,
      })
    ).toThrow("must all be mutually distinct.");
  });

  it("fails when secrets are not mutually distinct under postgres backend", () => {
    expect(() =>
      validateServerEnv({
        APP_RUNTIME_PROFILE: "showcase",
        APP_DATA_BACKEND: "postgres",
        DATABASE_URL: VALID_POSTGRES_URL,
        BETTER_AUTH_SECRET: VALID_DEV_SECRET,
        BETTER_AUTH_URL: "http://localhost:3000",
        OTP_PEPPER_SECRET: VALID_DEV_SECRET, // Duplicate
        PHONE_ALIAS_HMAC_KEY: VALID_ALIAS_KEY,
        PHONE_LOOKUP_HMAC_KEY: VALID_LOOKUP_KEY,
        STAFF_LOGIN_HMAC_KEY: VALID_STAFF_LOGIN_KEY,
        PASS_HMAC_SECRET: VALID_PASS_SECRET,
        PIN_HMAC_SECRET: VALID_PIN_SECRET,
      })
    ).toThrow(
      "Configuration error: BETTER_AUTH_SECRET, OTP_PEPPER_SECRET, PHONE_ALIAS_HMAC_KEY, PHONE_LOOKUP_HMAC_KEY, STAFF_LOGIN_HMAC_KEY, PASS_HMAC_SECRET, and PIN_HMAC_SECRET must all be mutually distinct."
    );
  });

  it("fails when STAFF_LOGIN_HMAC_KEY is duplicate with BETTER_AUTH_SECRET", () => {
    expect(() =>
      validateServerEnv({
        APP_RUNTIME_PROFILE: "showcase",
        APP_DATA_BACKEND: "postgres",
        DATABASE_URL: VALID_POSTGRES_URL,
        BETTER_AUTH_SECRET: VALID_DEV_SECRET,
        BETTER_AUTH_URL: "http://localhost:3000",
        OTP_PEPPER_SECRET: VALID_PEPPER_SECRET,
        PHONE_ALIAS_HMAC_KEY: VALID_ALIAS_KEY,
        PHONE_LOOKUP_HMAC_KEY: VALID_LOOKUP_KEY,
        STAFF_LOGIN_HMAC_KEY: VALID_DEV_SECRET, // Duplicate
        PASS_HMAC_SECRET: VALID_PASS_SECRET,
        PIN_HMAC_SECRET: VALID_PIN_SECRET,
      })
    ).toThrow(
      "Configuration error: BETTER_AUTH_SECRET, OTP_PEPPER_SECRET, PHONE_ALIAS_HMAC_KEY, PHONE_LOOKUP_HMAC_KEY, STAFF_LOGIN_HMAC_KEY, PASS_HMAC_SECRET, and PIN_HMAC_SECRET must all be mutually distinct."
    );
  });

  it("fails when BETTER_AUTH_SECRET is missing under postgres backend", () => {
    expect(() =>
      validateServerEnv({
        APP_RUNTIME_PROFILE: "showcase",
        APP_DATA_BACKEND: "postgres",
        DATABASE_URL: VALID_POSTGRES_URL,
        BETTER_AUTH_URL: "http://localhost:3000",
      })
    ).toThrow("Configuration error: BETTER_AUTH_SECRET is required when using postgres backend.");
  });

  it("fails when BETTER_AUTH_SECRET is shorter than 32 characters", () => {
    expect(() =>
      validateServerEnv({
        APP_RUNTIME_PROFILE: "showcase",
        APP_DATA_BACKEND: "postgres",
        DATABASE_URL: VALID_POSTGRES_URL,
        BETTER_AUTH_SECRET: "too-short",
        BETTER_AUTH_URL: "http://localhost:3000",
      })
    ).toThrow("Configuration error: BETTER_AUTH_SECRET must be at least 32 characters.");
  });

  it("fails when BETTER_AUTH_SECRET has low entropy", () => {
    expect(() =>
      validateServerEnv({
        APP_RUNTIME_PROFILE: "showcase",
        APP_DATA_BACKEND: "postgres",
        DATABASE_URL: VALID_POSTGRES_URL,
        BETTER_AUTH_SECRET: "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
        BETTER_AUTH_URL: "http://localhost:3000",
      })
    ).toThrow("Configuration error: BETTER_AUTH_SECRET must have sufficient entropy.");
  });

  it("fails in production when BETTER_AUTH_SECRET contains placeholder value", () => {
    expect(() =>
      validateServerEnv({
        APP_RUNTIME_PROFILE: "production",
        APP_DATA_BACKEND: "postgres",
        DATABASE_URL: VALID_POSTGRES_URL,
        BETTER_AUTH_SECRET: "example-secret-that-is-at-least-32-chars-long",
        BETTER_AUTH_URL: "https://waffarhacars.com",
      })
    ).toThrow("Configuration error: BETTER_AUTH_SECRET contains non-production placeholder value.");
  });

  it("fails when BETTER_AUTH_URL is missing under postgres backend", () => {
    expect(() =>
      validateServerEnv({
        APP_RUNTIME_PROFILE: "showcase",
        APP_DATA_BACKEND: "postgres",
        DATABASE_URL: VALID_POSTGRES_URL,
        BETTER_AUTH_SECRET: VALID_DEV_SECRET,
      })
    ).toThrow("Configuration error: BETTER_AUTH_URL is required when using postgres backend.");
  });

  it("fails when BETTER_AUTH_URL is malformed", () => {
    expect(() =>
      validateServerEnv({
        APP_RUNTIME_PROFILE: "showcase",
        APP_DATA_BACKEND: "postgres",
        DATABASE_URL: VALID_POSTGRES_URL,
        BETTER_AUTH_SECRET: VALID_DEV_SECRET,
        BETTER_AUTH_URL: "not-a-valid-url",
      })
    ).toThrow("Configuration error: BETTER_AUTH_URL must be a valid absolute URL.");
  });

  it("fails when BETTER_AUTH_URL contains credentials", () => {
    expect(() =>
      validateServerEnv({
        APP_RUNTIME_PROFILE: "showcase",
        APP_DATA_BACKEND: "postgres",
        DATABASE_URL: VALID_POSTGRES_URL,
        BETTER_AUTH_SECRET: VALID_DEV_SECRET,
        BETTER_AUTH_URL: "http://admin:password@localhost:3000",
      })
    ).toThrow("Configuration error: BETTER_AUTH_URL must not contain credentials.");
  });

  it("fails when BETTER_AUTH_URL contains query parameters", () => {
    expect(() =>
      validateServerEnv({
        APP_RUNTIME_PROFILE: "showcase",
        APP_DATA_BACKEND: "postgres",
        DATABASE_URL: VALID_POSTGRES_URL,
        BETTER_AUTH_SECRET: VALID_DEV_SECRET,
        BETTER_AUTH_URL: "http://localhost:3000?foo=bar",
      })
    ).toThrow("Configuration error: BETTER_AUTH_URL must not contain query parameters.");
  });

  it("fails when BETTER_AUTH_URL contains URL fragment", () => {
    expect(() =>
      validateServerEnv({
        APP_RUNTIME_PROFILE: "showcase",
        APP_DATA_BACKEND: "postgres",
        DATABASE_URL: VALID_POSTGRES_URL,
        BETTER_AUTH_SECRET: VALID_DEV_SECRET,
        BETTER_AUTH_URL: "http://localhost:3000#section",
      })
    ).toThrow("Configuration error: BETTER_AUTH_URL must not contain a URL fragment.");
  });

  it("fails when BETTER_AUTH_URL contains a sub-path", () => {
    expect(() =>
      validateServerEnv({
        APP_RUNTIME_PROFILE: "showcase",
        APP_DATA_BACKEND: "postgres",
        DATABASE_URL: VALID_POSTGRES_URL,
        BETTER_AUTH_SECRET: VALID_DEV_SECRET,
        BETTER_AUTH_URL: "http://localhost:3000/api/auth",
      })
    ).toThrow("Configuration error: BETTER_AUTH_URL must not contain a sub-path.");
  });

  it("fails when HTTP is used in production profile", () => {
    expect(() =>
      validateServerEnv({
        APP_RUNTIME_PROFILE: "production",
        APP_DATA_BACKEND: "postgres",
        DATABASE_URL: VALID_POSTGRES_URL,
        BETTER_AUTH_SECRET: VALID_PROD_SECRET,
        BETTER_AUTH_URL: "http://waffarhacars.com",
      })
    ).toThrow("Configuration error: BETTER_AUTH_URL must use HTTPS in production.");
  });

  it("fails when localhost is used in production profile", () => {
    expect(() =>
      validateServerEnv({
        APP_RUNTIME_PROFILE: "production",
        APP_DATA_BACKEND: "postgres",
        DATABASE_URL: VALID_POSTGRES_URL,
        BETTER_AUTH_SECRET: VALID_PROD_SECRET,
        BETTER_AUTH_URL: "https://localhost:3000",
      })
    ).toThrow("Configuration error: BETTER_AUTH_URL cannot use localhost in production.");
  });

  it("fails when HTTP is used with non-local hostname outside production", () => {
    expect(() =>
      validateServerEnv({
        APP_RUNTIME_PROFILE: "showcase",
        APP_DATA_BACKEND: "postgres",
        DATABASE_URL: VALID_POSTGRES_URL,
        BETTER_AUTH_SECRET: VALID_DEV_SECRET,
        BETTER_AUTH_URL: "http://external-host.com",
      })
    ).toThrow(
      "Configuration error: HTTP BETTER_AUTH_URL is only permitted on localhost outside production."
    );
  });

  it("fails when wildcard origin is configured", () => {
    expect(() =>
      validateServerEnv({
        APP_RUNTIME_PROFILE: "showcase",
        APP_DATA_BACKEND: "postgres",
        DATABASE_URL: VALID_POSTGRES_URL,
        BETTER_AUTH_SECRET: VALID_DEV_SECRET,
        BETTER_AUTH_URL: "http://localhost:3000",
        AUTH_TRUSTED_ORIGINS: "*",
      })
    ).toThrow("Configuration error: Wildcard origins are not permitted.");
  });

  it("parses multiple valid trusted origins", () => {
    const env = validateServerEnv({
      APP_RUNTIME_PROFILE: "showcase",
      APP_DATA_BACKEND: "postgres",
      DATABASE_URL: VALID_POSTGRES_URL,
      BETTER_AUTH_SECRET: VALID_DEV_SECRET,
      BETTER_AUTH_URL: "http://localhost:3000",
      OTP_PEPPER_SECRET: VALID_PEPPER_SECRET,
      PHONE_ALIAS_HMAC_KEY: VALID_ALIAS_KEY,
      PHONE_LOOKUP_HMAC_KEY: VALID_LOOKUP_KEY,
      STAFF_LOGIN_HMAC_KEY: VALID_STAFF_LOGIN_KEY,
      PASS_HMAC_SECRET: VALID_PASS_SECRET,
      PIN_HMAC_SECRET: VALID_PIN_SECRET,
      AUTH_TRUSTED_ORIGINS: "http://127.0.0.1:3000, https://admin.waffarhacars.local",
    });
    expect(env.AUTH_TRUSTED_ORIGINS).toEqual([
      "http://localhost:3000",
      "http://127.0.0.1:3000",
      "https://admin.waffarhacars.local",
    ]);
  });

  it("fails when AUTH_TRUSTED_ORIGINS contains a non-local HTTP URL outside production", () => {
    expect(() =>
      validateServerEnv({
        APP_RUNTIME_PROFILE: "showcase",
        APP_DATA_BACKEND: "postgres",
        DATABASE_URL: VALID_POSTGRES_URL,
        BETTER_AUTH_SECRET: VALID_DEV_SECRET,
        BETTER_AUTH_URL: "http://localhost:3000",
        AUTH_TRUSTED_ORIGINS: "http://remote-site.com",
      })
    ).toThrow(
      "Configuration error: HTTP Trusted origin is only permitted on localhost outside production."
    );
  });

  it("fails when AUTH_TRUSTED_ORIGINS contains an HTTP URL in production", () => {
    expect(() =>
      validateServerEnv({
        APP_RUNTIME_PROFILE: "production",
        APP_DATA_BACKEND: "postgres",
        DATABASE_URL: VALID_POSTGRES_URL,
        BETTER_AUTH_SECRET: VALID_PROD_SECRET,
        BETTER_AUTH_URL: "https://waffarhacars.com",
        AUTH_TRUSTED_ORIGINS: "http://admin.waffarhacars.com",
      })
    ).toThrow("Configuration error: Trusted origin must use HTTPS in production.");
  });

  it("fails when AUTH_TRUSTED_ORIGINS contains https://localhost in production", () => {
    expect(() =>
      validateServerEnv({
        APP_RUNTIME_PROFILE: "production",
        APP_DATA_BACKEND: "postgres",
        DATABASE_URL: VALID_POSTGRES_URL,
        BETTER_AUTH_SECRET: VALID_PROD_SECRET,
        BETTER_AUTH_URL: "https://waffarhacars.com",
        AUTH_TRUSTED_ORIGINS: "https://localhost",
      })
    ).toThrow("Configuration error: Trusted origin cannot use localhost in production.");
  });

  it("fails when AUTH_TRUSTED_ORIGINS contains https://127.0.0.1 in production", () => {
    expect(() =>
      validateServerEnv({
        APP_RUNTIME_PROFILE: "production",
        APP_DATA_BACKEND: "postgres",
        DATABASE_URL: VALID_POSTGRES_URL,
        BETTER_AUTH_SECRET: VALID_PROD_SECRET,
        BETTER_AUTH_URL: "https://waffarhacars.com",
        AUTH_TRUSTED_ORIGINS: "https://127.0.0.1",
      })
    ).toThrow("Configuration error: Trusted origin cannot use localhost in production.");
  });

  it("fails when AUTH_TRUSTED_ORIGINS contains an HTTPS .local hostname in production", () => {
    expect(() =>
      validateServerEnv({
        APP_RUNTIME_PROFILE: "production",
        APP_DATA_BACKEND: "postgres",
        DATABASE_URL: VALID_POSTGRES_URL,
        BETTER_AUTH_SECRET: VALID_PROD_SECRET,
        BETTER_AUTH_URL: "https://waffarhacars.com",
        AUTH_TRUSTED_ORIGINS: "https://admin.waffarhacars.local",
      })
    ).toThrow("Configuration error: Trusted origin cannot use localhost in production.");
  });

  it("fails when AUTH_TRUSTED_ORIGINS contains sub-paths or query parameters", () => {
    expect(() =>
      validateServerEnv({
        APP_RUNTIME_PROFILE: "showcase",
        APP_DATA_BACKEND: "postgres",
        DATABASE_URL: VALID_POSTGRES_URL,
        BETTER_AUTH_SECRET: VALID_DEV_SECRET,
        BETTER_AUTH_URL: "http://localhost:3000",
        AUTH_TRUSTED_ORIGINS: "https://admin.waffarhacars.com/subpath",
      })
    ).toThrow("Configuration error: Trusted origin must not contain a sub-path.");

    expect(() =>
      validateServerEnv({
        APP_RUNTIME_PROFILE: "showcase",
        APP_DATA_BACKEND: "postgres",
        DATABASE_URL: VALID_POSTGRES_URL,
        BETTER_AUTH_SECRET: VALID_DEV_SECRET,
        BETTER_AUTH_URL: "http://localhost:3000",
        AUTH_TRUSTED_ORIGINS: "https://admin.waffarhacars.com?param=val",
      })
    ).toThrow("Configuration error: Trusted origin must not contain query parameters.");
  });

  it("fails when AUTH_TRUSTED_ORIGINS contains credentials", () => {
    expect(() =>
      validateServerEnv({
        APP_RUNTIME_PROFILE: "showcase",
        APP_DATA_BACKEND: "postgres",
        DATABASE_URL: VALID_POSTGRES_URL,
        BETTER_AUTH_SECRET: VALID_DEV_SECRET,
        BETTER_AUTH_URL: "http://localhost:3000",
        AUTH_TRUSTED_ORIGINS: "https://user:pass@admin.waffarhacars.com",
      })
    ).toThrow("Configuration error: Trusted origin must not contain credentials.");
  });

  it("sanitizes errors and never prints secrets in error messages", () => {
    const sensitiveSecret = "sensitive-super-secret-key-12345-never-leak";
    try {
      validateServerEnv({
        APP_RUNTIME_PROFILE: "production",
        APP_DATA_BACKEND: "postgres",
        DATABASE_URL: VALID_POSTGRES_URL,
        BETTER_AUTH_SECRET: sensitiveSecret,
        BETTER_AUTH_URL: "http://insecure-http.com",
      });
      expect.unreachable("should have thrown");
    } catch (err: unknown) {
      const message = (err as Error).message;
      expect(message).not.toContain(sensitiveSecret);
      expect(message).toContain("Configuration error");
    }
  });

  describe("OTP_DISPATCH_TIMEOUT_MS validation", () => {
    it("defaults to 8000 when missing", () => {
      const env = validateServerEnv({
        APP_RUNTIME_PROFILE: "showcase",
        APP_DATA_BACKEND: "demo",
      });
      expect(env.OTP_DISPATCH_TIMEOUT_MS).toBe(8000);
    });

    it("parses valid integer timeout values within [100, 30000]", () => {
      const env1 = validateServerEnv({
        APP_RUNTIME_PROFILE: "showcase",
        APP_DATA_BACKEND: "demo",
        OTP_DISPATCH_TIMEOUT_MS: "100",
      });
      expect(env1.OTP_DISPATCH_TIMEOUT_MS).toBe(100);

      const env2 = validateServerEnv({
        APP_RUNTIME_PROFILE: "showcase",
        APP_DATA_BACKEND: "demo",
        OTP_DISPATCH_TIMEOUT_MS: "5000",
      });
      expect(env2.OTP_DISPATCH_TIMEOUT_MS).toBe(5000);

      const env3 = validateServerEnv({
        APP_RUNTIME_PROFILE: "showcase",
        APP_DATA_BACKEND: "demo",
        OTP_DISPATCH_TIMEOUT_MS: "30000",
      });
      expect(env3.OTP_DISPATCH_TIMEOUT_MS).toBe(30000);
    });

    it("fails when OTP_DISPATCH_TIMEOUT_MS is 0", () => {
      expect(() =>
        validateServerEnv({
          APP_RUNTIME_PROFILE: "showcase",
          APP_DATA_BACKEND: "demo",
          OTP_DISPATCH_TIMEOUT_MS: "0",
        })
      ).toThrow();
    });

    it("fails when OTP_DISPATCH_TIMEOUT_MS is negative", () => {
      expect(() =>
        validateServerEnv({
          APP_RUNTIME_PROFILE: "showcase",
          APP_DATA_BACKEND: "demo",
          OTP_DISPATCH_TIMEOUT_MS: "-100",
        })
      ).toThrow();
    });

    it("fails when OTP_DISPATCH_TIMEOUT_MS is NaN", () => {
      expect(() =>
        validateServerEnv({
          APP_RUNTIME_PROFILE: "showcase",
          APP_DATA_BACKEND: "demo",
          OTP_DISPATCH_TIMEOUT_MS: "not-a-number",
        })
      ).toThrow();
    });

    it("fails when OTP_DISPATCH_TIMEOUT_MS is Infinity", () => {
      expect(() =>
        validateServerEnv({
          APP_RUNTIME_PROFILE: "showcase",
          APP_DATA_BACKEND: "demo",
          OTP_DISPATCH_TIMEOUT_MS: "Infinity",
        })
      ).toThrow();
    });

    it("fails when OTP_DISPATCH_TIMEOUT_MS exceeds 30000", () => {
      expect(() =>
        validateServerEnv({
          APP_RUNTIME_PROFILE: "showcase",
          APP_DATA_BACKEND: "demo",
          OTP_DISPATCH_TIMEOUT_MS: "30001",
        })
      ).toThrow();
    });

    it("getOtpDispatchTimeoutMs returns schema default 8000 when variable is unset", () => {
      const prevProfile = process.env.APP_RUNTIME_PROFILE;
      const prevBackend = process.env.APP_DATA_BACKEND;
      try {
        process.env.APP_RUNTIME_PROFILE = "showcase";
        process.env.APP_DATA_BACKEND = "demo";
        delete process.env.OTP_DISPATCH_TIMEOUT_MS;
        resetServerEnvCache();
        expect(getOtpDispatchTimeoutMs()).toBe(8000);
      } finally {
        process.env.APP_RUNTIME_PROFILE = prevProfile;
        process.env.APP_DATA_BACKEND = prevBackend;
        resetServerEnvCache();
      }
    });

    it("getOtpDispatchTimeoutMs returns validated integer when set to valid bound", () => {
      const prevProfile = process.env.APP_RUNTIME_PROFILE;
      const prevBackend = process.env.APP_DATA_BACKEND;
      try {
        process.env.APP_RUNTIME_PROFILE = "showcase";
        process.env.APP_DATA_BACKEND = "demo";
        process.env.OTP_DISPATCH_TIMEOUT_MS = "5000";
        resetServerEnvCache();
        expect(getOtpDispatchTimeoutMs()).toBe(5000);
      } finally {
        delete process.env.OTP_DISPATCH_TIMEOUT_MS;
        process.env.APP_RUNTIME_PROFILE = prevProfile;
        process.env.APP_DATA_BACKEND = prevBackend;
        resetServerEnvCache();
      }
    });

    it("getOtpDispatchTimeoutMs fails closed and throws when configured with invalid value", () => {
      const prevProfile = process.env.APP_RUNTIME_PROFILE;
      const prevBackend = process.env.APP_DATA_BACKEND;
      try {
        process.env.APP_RUNTIME_PROFILE = "showcase";
        process.env.APP_DATA_BACKEND = "demo";
        process.env.OTP_DISPATCH_TIMEOUT_MS = "invalid-value";
        resetServerEnvCache();
        expect(() => getOtpDispatchTimeoutMs()).toThrow();
      } finally {
        delete process.env.OTP_DISPATCH_TIMEOUT_MS;
        process.env.APP_RUNTIME_PROFILE = prevProfile;
        process.env.APP_DATA_BACKEND = prevBackend;
        resetServerEnvCache();
      }
    });
  });

  describe("Trusted proxy hop configuration", () => {
    // A production deployment left at TRUSTED_PROXY_HOPS=0 resolves every request to
    // the loopback fallback, so all per-IP rate-limit buckets collapse into one shared
    // key and the IP limiter becomes a platform-wide denial of service.
    const productionBase = {
      APP_RUNTIME_PROFILE: "production",
      APP_DATA_BACKEND: "postgres",
      DATABASE_URL: VALID_POSTGRES_URL,
      BETTER_AUTH_SECRET: VALID_PROD_SECRET,
      BETTER_AUTH_URL: "https://app.waffarhacars.com",
      OTP_PEPPER_SECRET: VALID_PROD_PEPPER,
      PHONE_ALIAS_HMAC_KEY: VALID_PROD_ALIAS,
      PHONE_LOOKUP_HMAC_KEY: VALID_PROD_LOOKUP,
      STAFF_LOGIN_HMAC_KEY: VALID_PROD_STAFF_LOGIN,
      PASS_HMAC_SECRET: VALID_PROD_PASS,
      PIN_HMAC_SECRET: VALID_PROD_PIN,
    };

    it("rejects production with zero trusted proxy hops", () => {
      expect(() => validateServerEnv({ ...productionBase, TRUSTED_PROXY_HOPS: "0" })).toThrow(
        "Configuration error: TRUSTED_PROXY_HOPS must be at least 1 in production."
      );
    });

    it("rejects production when the hop count is simply absent", () => {
      // The schema default is 0, so an unset variable must fail exactly as "0" does
      // rather than silently selecting the unsafe value.
      expect(() => validateServerEnv({ ...productionBase })).toThrow(
        "Configuration error: TRUSTED_PROXY_HOPS must be at least 1 in production."
      );
    });

    it("passes the hop check and reaches the SMS provider gate once hops are set", () => {
      // Proves the rule is ordered before the SMS gate rather than being dead code
      // behind it: with valid hops, the next production blocker is the provider.
      expect(() => validateServerEnv({ ...productionBase, TRUSTED_PROXY_HOPS: "1" })).toThrow(
        /Production runtime requires an active, implemented SMS aggregator/
      );
    });

    it("accepts showcase with zero trusted proxy hops for direct local serving", () => {
      const env = validateServerEnv({
        APP_RUNTIME_PROFILE: "showcase",
        APP_DATA_BACKEND: "demo",
        TRUSTED_PROXY_HOPS: "0",
      });
      expect(env.TRUSTED_PROXY_HOPS).toBe(0);
    });

    it("carries a configured hop count through unchanged", () => {
      const env = validateServerEnv({
        APP_RUNTIME_PROFILE: "showcase",
        APP_DATA_BACKEND: "demo",
        TRUSTED_PROXY_HOPS: "2",
      });
      expect(env.TRUSTED_PROXY_HOPS).toBe(2);
    });
  });

  describe("SMS spend controls", () => {
    const showcaseBase = {
      APP_RUNTIME_PROFILE: "showcase",
      APP_DATA_BACKEND: "demo",
    };

    it("defaults to a bounded per-phone and platform budget with dispatch enabled", () => {
      const env = validateServerEnv({ ...showcaseBase });
      expect(env.OTP_SMS_DAILY_CAP_PER_PHONE).toBe(10);
      expect(env.OTP_SMS_DAILY_CAP_PER_IP).toBe(100);
      expect(env.OTP_SMS_GLOBAL_DAILY_CAP).toBe(5000);
      expect(env.OTP_SMS_DISPATCH_ENABLED).toBe(true);
    });

    it("accepts explicit caps and the kill switch", () => {
      const env = validateServerEnv({
        ...showcaseBase,
        OTP_SMS_DAILY_CAP_PER_PHONE: "3",
        OTP_SMS_GLOBAL_DAILY_CAP: "250",
        OTP_SMS_DISPATCH_ENABLED: "false",
      });
      expect(env.OTP_SMS_DAILY_CAP_PER_PHONE).toBe(3);
      expect(env.OTP_SMS_GLOBAL_DAILY_CAP).toBe(250);
      expect(env.OTP_SMS_DISPATCH_ENABLED).toBe(false);
    });

    it("rejects a zero or negative per-phone cap rather than disabling the limit", () => {
      expect(() =>
        validateServerEnv({ ...showcaseBase, OTP_SMS_DAILY_CAP_PER_PHONE: "0" })
      ).toThrow("Configuration error: Invalid server environment configuration.");
      expect(() => validateServerEnv({ ...showcaseBase, OTP_SMS_DAILY_CAP_PER_IP: "0" })).toThrow(
        "Configuration error: Invalid server environment configuration."
      );
      expect(() => validateServerEnv({ ...showcaseBase, OTP_SMS_GLOBAL_DAILY_CAP: "-1" })).toThrow(
        "Configuration error: Invalid server environment configuration."
      );
    });

    it("rejects a non-boolean kill switch value instead of coercing it", () => {
      expect(() => validateServerEnv({ ...showcaseBase, OTP_SMS_DISPATCH_ENABLED: "no" })).toThrow(
        "Configuration error: Invalid server environment configuration."
      );
    });
  });
});
