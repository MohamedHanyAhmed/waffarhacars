import "server-only";
import { z } from "zod";

export type AppRuntimeProfile = "showcase" | "production";
export type AppDataBackend = "demo" | "postgres";
export type PublicationPilotCluster =
  "NASR_CITY_HELIOPOLIS" | "NEW_CAIRO" | "MAADI" | "OCTOBER_ZAYED";

const POSTGRES_URL_REGEX = /^postgres(?:ql)?:\/\//i;

const RawServerEnvSchema = z.object({
  APP_RUNTIME_PROFILE: z.enum(["showcase", "production"], {
    message: "Invalid or missing APP_RUNTIME_PROFILE",
  }),
  APP_DATA_BACKEND: z.enum(["demo", "postgres"], {
    message: "Invalid or missing APP_DATA_BACKEND",
  }),
  DATABASE_URL: z.string().optional(),
  DATABASE_DIRECT_URL: z.string().optional(),
  DATABASE_POOL_MAX: z.coerce.number().int().min(1).max(100).default(10),
  DATABASE_CONNECTION_TIMEOUT_MS: z.coerce.number().int().min(250).max(60000).default(5000),
  DATABASE_IDLE_TIMEOUT_MS: z.coerce.number().int().min(1000).max(300000).default(10000),
  DATABASE_STATEMENT_TIMEOUT_MS: z.coerce.number().int().min(250).max(60000).default(5000),
  BETTER_AUTH_SECRET: z.string().optional(),
  BETTER_AUTH_URL: z.string().optional(),
  AUTH_TRUSTED_ORIGINS: z.string().optional(),
  OTP_PEPPER_SECRET: z.string().optional(),
  PHONE_ALIAS_HMAC_KEY: z.string().optional(),
  PHONE_LOOKUP_HMAC_KEY: z.string().optional(),
  STAFF_LOGIN_HMAC_KEY: z.string().optional(),
  PASS_HMAC_SECRET: z.string().optional(),
  PIN_HMAC_SECRET: z.string().optional(),
  OTP_SMS_PROVIDER: z.enum(["test", "dev_capture", "egyptian_gateway"]).optional(),
  OTP_DISPATCH_TIMEOUT_MS: z.coerce.number().int().min(100).max(30000).default(8000),
  TRUSTED_PROXY_HOPS: z.coerce.number().int().min(0).max(10).default(0),
  // SMS spend controls. The per-phone cap bounds abuse of a single number; the
  // platform cap bounds total aggregator spend across all numbers; the kill
  // switch allows dispatch to be stopped without a redeploy.
  OTP_SMS_DAILY_CAP_PER_PHONE: z.coerce.number().int().min(1).max(100).default(10),
  OTP_SMS_DAILY_CAP_PER_IP: z.coerce.number().int().min(1).max(100000).default(100),
  OTP_SMS_GLOBAL_DAILY_CAP: z.coerce.number().int().min(1).max(1000000).default(5000),
  OTP_SMS_DISPATCH_ENABLED: z
    .preprocess((value) => value ?? "true", z.enum(["true", "false"]))
    .transform((value) => value === "true"),
  OFFER_EVIDENCE_PACKET_REPOSITORY_READY: z
    .preprocess((value) => value ?? "false", z.enum(["true", "false"]))
    .transform((value) => value === "true"),
  OFFER_PUBLICATION_ENABLED: z
    .preprocess((value) => value ?? "false", z.enum(["true", "false"]))
    .transform((value) => value === "true"),
  // A malformed pilot cluster must not prevent emergency withdrawal.
  OFFER_PUBLICATION_PILOT_CLUSTER: z.string().optional(),
});

export interface ServerEnv {
  APP_RUNTIME_PROFILE: AppRuntimeProfile;
  APP_DATA_BACKEND: AppDataBackend;
  DATABASE_URL: string | undefined;
  DATABASE_DIRECT_URL: string | undefined;
  DATABASE_POOL_MAX: number;
  DATABASE_CONNECTION_TIMEOUT_MS: number;
  DATABASE_IDLE_TIMEOUT_MS: number;
  DATABASE_STATEMENT_TIMEOUT_MS: number;
  BETTER_AUTH_SECRET: string | undefined;
  BETTER_AUTH_URL: string | undefined;
  AUTH_TRUSTED_ORIGINS: string[];
  OTP_PEPPER_SECRET: string | undefined;
  PHONE_ALIAS_HMAC_KEY: string | undefined;
  PHONE_LOOKUP_HMAC_KEY: string | undefined;
  STAFF_LOGIN_HMAC_KEY: string | undefined;
  PASS_HMAC_SECRET: string | undefined;
  PIN_HMAC_SECRET: string | undefined;
  OTP_SMS_PROVIDER: "test" | "dev_capture" | "egyptian_gateway";
  OTP_DISPATCH_TIMEOUT_MS: number;
  TRUSTED_PROXY_HOPS: number;
  OTP_SMS_DAILY_CAP_PER_PHONE: number;
  OTP_SMS_DAILY_CAP_PER_IP: number;
  OTP_SMS_GLOBAL_DAILY_CAP: number;
  OTP_SMS_DISPATCH_ENABLED: boolean;
  OFFER_EVIDENCE_PACKET_REPOSITORY_READY: boolean;
  OFFER_PUBLICATION_ENABLED: boolean;
  OFFER_PUBLICATION_PILOT_CLUSTER: PublicationPilotCluster | null;
}

let cachedEnv: ServerEnv | null = null;

function validateOriginUrl(
  rawUrl: string,
  profile: AppRuntimeProfile,
  label: string = "origin"
): URL {
  if (rawUrl.includes("*")) {
    throw new Error("Configuration error: Wildcard origins are not permitted.");
  }

  let parsed: URL;
  try {
    parsed = new URL(rawUrl);
  } catch {
    throw new Error(`Configuration error: ${label} must be a valid absolute URL.`);
  }

  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    throw new Error(`Configuration error: ${label} must use http or https protocol.`);
  }

  if (parsed.username || parsed.password) {
    throw new Error(`Configuration error: ${label} must not contain credentials.`);
  }

  if (parsed.search || parsed.searchParams.size > 0) {
    throw new Error(`Configuration error: ${label} must not contain query parameters.`);
  }

  if (parsed.hash) {
    throw new Error(`Configuration error: ${label} must not contain a URL fragment.`);
  }

  if (parsed.pathname !== "" && parsed.pathname !== "/") {
    throw new Error(`Configuration error: ${label} must not contain a sub-path.`);
  }

  if (profile === "production") {
    if (parsed.protocol !== "https:") {
      throw new Error(`Configuration error: ${label} must use HTTPS in production.`);
    }
    const host = parsed.hostname.toLowerCase();
    if (host === "localhost" || host === "127.0.0.1" || host === "::1" || host.endsWith(".local")) {
      throw new Error(`Configuration error: ${label} cannot use localhost in production.`);
    }
  } else {
    if (parsed.protocol === "http:") {
      const host = parsed.hostname.toLowerCase();
      if (host !== "localhost" && host !== "127.0.0.1" && host !== "::1") {
        throw new Error(
          `Configuration error: HTTP ${label} is only permitted on localhost outside production.`
        );
      }
    }
  }

  return parsed;
}

function validateAuthUrl(rawUrl: string, profile: AppRuntimeProfile): URL {
  return validateOriginUrl(rawUrl, profile, "BETTER_AUTH_URL");
}

function validateAuthSecret(
  secret: string,
  profile: AppRuntimeProfile,
  varName = "BETTER_AUTH_SECRET"
): void {
  if (secret.length < 32) {
    throw new Error(`Configuration error: ${varName} must be at least 32 characters.`);
  }

  // Ensure reasonable entropy: not repetitive single characters
  const uniqueChars = new Set(secret);
  if (uniqueChars.size < 8) {
    throw new Error(`Configuration error: ${varName} must have sufficient entropy.`);
  }

  if (profile === "production") {
    const lower = secret.toLowerCase();
    if (
      lower.includes("example") ||
      lower.includes("placeholder") ||
      lower.includes("test-secret")
    ) {
      throw new Error(`Configuration error: ${varName} contains non-production placeholder value.`);
    }
  }
}

export function validateServerEnv(
  source: Record<string, string | undefined> = process.env
): ServerEnv {
  const parseResult = RawServerEnvSchema.safeParse(source);
  if (!parseResult.success) {
    throw new Error("Configuration error: Invalid server environment configuration.");
  }

  const data = parseResult.data;

  // Rule 1: production + demo is strictly prohibited (fail-closed)
  if (data.APP_RUNTIME_PROFILE === "production" && data.APP_DATA_BACKEND === "demo") {
    throw new Error(
      "Configuration error: Production runtime profile cannot use demo data backend."
    );
  }

  // Rule 2: When backend is postgres, DATABASE_URL is required and must match PostgreSQL protocol
  if (data.APP_DATA_BACKEND === "postgres") {
    if (!data.DATABASE_URL || !POSTGRES_URL_REGEX.test(data.DATABASE_URL.trim())) {
      throw new Error(
        "Configuration error: DATABASE_URL must be a valid PostgreSQL connection string."
      );
    }
  }

  // Validate DATABASE_DIRECT_URL if provided
  if (data.DATABASE_DIRECT_URL && !POSTGRES_URL_REGEX.test(data.DATABASE_DIRECT_URL.trim())) {
    throw new Error(
      "Configuration error: DATABASE_DIRECT_URL must be a valid PostgreSQL connection string."
    );
  }

  // Rule 3: Auth environment requirements when backend is postgres
  let validatedAuthUrl: string | undefined;
  let trustedOrigins: string[] = [];

  if (data.APP_DATA_BACKEND === "postgres") {
    if (!data.BETTER_AUTH_SECRET || !data.BETTER_AUTH_SECRET.trim()) {
      throw new Error(
        "Configuration error: BETTER_AUTH_SECRET is required when using postgres backend."
      );
    }
    validateAuthSecret(data.BETTER_AUTH_SECRET.trim(), data.APP_RUNTIME_PROFILE);

    if (!data.BETTER_AUTH_URL || !data.BETTER_AUTH_URL.trim()) {
      throw new Error(
        "Configuration error: BETTER_AUTH_URL is required when using postgres backend."
      );
    }
    const parsedUrl = validateAuthUrl(data.BETTER_AUTH_URL.trim(), data.APP_RUNTIME_PROFILE);
    validatedAuthUrl = parsedUrl.origin;
    trustedOrigins.push(parsedUrl.origin);
  } else if (data.BETTER_AUTH_URL && data.BETTER_AUTH_URL.trim()) {
    // If provided in showcase/demo, still validate format safely
    const parsedUrl = validateAuthUrl(data.BETTER_AUTH_URL.trim(), data.APP_RUNTIME_PROFILE);
    validatedAuthUrl = parsedUrl.origin;
    trustedOrigins.push(parsedUrl.origin);
    if (data.BETTER_AUTH_SECRET && data.BETTER_AUTH_SECRET.trim()) {
      validateAuthSecret(data.BETTER_AUTH_SECRET.trim(), data.APP_RUNTIME_PROFILE);
    }
  }

  // Parse any additional trusted origins
  if (data.AUTH_TRUSTED_ORIGINS && data.AUTH_TRUSTED_ORIGINS.trim()) {
    const split = data.AUTH_TRUSTED_ORIGINS.split(",")
      .map((s) => s.trim())
      .filter(Boolean);
    for (const originStr of split) {
      const parsedOrigin = validateOriginUrl(originStr, data.APP_RUNTIME_PROFILE, "Trusted origin");
      if (!trustedOrigins.includes(parsedOrigin.origin)) {
        trustedOrigins.push(parsedOrigin.origin);
      }
    }
  }

  // Rule 4: TRUSTED_PROXY_HOPS must be set deliberately once real traffic is served.
  // getClientIp() returns the loopback fallback for every request when this is 0,
  // which collapses all per-IP rate-limit buckets into a single shared key and turns
  // the IP limiter into a platform-wide denial of service: the 21st OTP request from
  // anyone in the window is refused. Deployments terminate TLS behind at least one
  // proxy, so 0 is never correct there.
  //
  // Ordered after secret and origin validation, which are the more fundamental
  // misconfigurations, but before the SMS provider gate, which currently rejects
  // every production config and would otherwise make this rule unreachable.
  if (data.APP_RUNTIME_PROFILE === "production" && data.TRUSTED_PROXY_HOPS < 1) {
    throw new Error(
      "Configuration error: TRUSTED_PROXY_HOPS must be at least 1 in production. " +
        "With 0 hops every request resolves to the loopback fallback and all per-IP " +
        "rate limits share one bucket. Set it to the number of proxies that append " +
        "to X-Forwarded-For in front of the application."
    );
  }

  const smsProvider =
    data.OTP_SMS_PROVIDER ||
    (data.APP_RUNTIME_PROFILE === "production" ? "egyptian_gateway" : "dev_capture");

  if (data.APP_RUNTIME_PROFILE === "production") {
    if (
      smsProvider === "test" ||
      smsProvider === "dev_capture" ||
      smsProvider === "egyptian_gateway"
    ) {
      throw new Error(
        "Configuration error: Production runtime requires an active, implemented SMS aggregator. EgyptianSmsGatewayStub is an unimplemented contract stub and cannot serve production authentication traffic."
      );
    }
  }

  const otpPepper = data.OTP_PEPPER_SECRET?.trim();
  const phoneAliasKey = data.PHONE_ALIAS_HMAC_KEY?.trim();
  const phoneLookupKey = data.PHONE_LOOKUP_HMAC_KEY?.trim();
  const staffLoginKey = data.STAFF_LOGIN_HMAC_KEY?.trim();
  const passKey = data.PASS_HMAC_SECRET?.trim();
  const pinKey = data.PIN_HMAC_SECRET?.trim();

  if (data.APP_DATA_BACKEND === "postgres") {
    if (!otpPepper) {
      throw new Error(
        "Configuration error: OTP_PEPPER_SECRET is required when using postgres backend."
      );
    }
    if (!phoneAliasKey) {
      throw new Error(
        "Configuration error: PHONE_ALIAS_HMAC_KEY is required when using postgres backend."
      );
    }
    if (!phoneLookupKey) {
      throw new Error(
        "Configuration error: PHONE_LOOKUP_HMAC_KEY is required when using postgres backend."
      );
    }
    if (!staffLoginKey) {
      throw new Error(
        "Configuration error: STAFF_LOGIN_HMAC_KEY is required when using postgres backend."
      );
    }
    if (!passKey) {
      throw new Error(
        "Configuration error: PASS_HMAC_SECRET is required when using postgres backend."
      );
    }
    if (!pinKey) {
      throw new Error(
        "Configuration error: PIN_HMAC_SECRET is required when using postgres backend."
      );
    }

    validateAuthSecret(otpPepper, data.APP_RUNTIME_PROFILE, "OTP_PEPPER_SECRET");
    validateAuthSecret(phoneAliasKey, data.APP_RUNTIME_PROFILE, "PHONE_ALIAS_HMAC_KEY");
    validateAuthSecret(phoneLookupKey, data.APP_RUNTIME_PROFILE, "PHONE_LOOKUP_HMAC_KEY");
    validateAuthSecret(staffLoginKey, data.APP_RUNTIME_PROFILE, "STAFF_LOGIN_HMAC_KEY");
    validateAuthSecret(passKey, data.APP_RUNTIME_PROFILE, "PASS_HMAC_SECRET");
    validateAuthSecret(pinKey, data.APP_RUNTIME_PROFILE, "PIN_HMAC_SECRET");

    if (
      new Set([
        data.BETTER_AUTH_SECRET,
        otpPepper,
        phoneAliasKey,
        phoneLookupKey,
        staffLoginKey,
        passKey,
        pinKey,
      ]).size < 7
    ) {
      throw new Error(
        "Configuration error: BETTER_AUTH_SECRET, OTP_PEPPER_SECRET, PHONE_ALIAS_HMAC_KEY, PHONE_LOOKUP_HMAC_KEY, STAFF_LOGIN_HMAC_KEY, PASS_HMAC_SECRET, and PIN_HMAC_SECRET must all be mutually distinct."
      );
    }
  }

  return {
    APP_RUNTIME_PROFILE: data.APP_RUNTIME_PROFILE,
    APP_DATA_BACKEND: data.APP_DATA_BACKEND,
    DATABASE_URL: data.DATABASE_URL?.trim(),
    DATABASE_DIRECT_URL: data.DATABASE_DIRECT_URL?.trim(),
    DATABASE_POOL_MAX: data.DATABASE_POOL_MAX,
    DATABASE_CONNECTION_TIMEOUT_MS: data.DATABASE_CONNECTION_TIMEOUT_MS,
    DATABASE_IDLE_TIMEOUT_MS: data.DATABASE_IDLE_TIMEOUT_MS,
    DATABASE_STATEMENT_TIMEOUT_MS: data.DATABASE_STATEMENT_TIMEOUT_MS,
    BETTER_AUTH_SECRET: data.BETTER_AUTH_SECRET?.trim(),
    BETTER_AUTH_URL: validatedAuthUrl,
    AUTH_TRUSTED_ORIGINS: trustedOrigins,
    OTP_PEPPER_SECRET: otpPepper,
    PHONE_ALIAS_HMAC_KEY: phoneAliasKey,
    PHONE_LOOKUP_HMAC_KEY: phoneLookupKey,
    STAFF_LOGIN_HMAC_KEY: staffLoginKey,
    PASS_HMAC_SECRET: passKey,
    PIN_HMAC_SECRET: pinKey,
    OTP_SMS_PROVIDER: smsProvider,
    OTP_DISPATCH_TIMEOUT_MS: data.OTP_DISPATCH_TIMEOUT_MS,
    TRUSTED_PROXY_HOPS: data.TRUSTED_PROXY_HOPS,
    OTP_SMS_DAILY_CAP_PER_PHONE: data.OTP_SMS_DAILY_CAP_PER_PHONE,
    OTP_SMS_DAILY_CAP_PER_IP: data.OTP_SMS_DAILY_CAP_PER_IP,
    OTP_SMS_GLOBAL_DAILY_CAP: data.OTP_SMS_GLOBAL_DAILY_CAP,
    OTP_SMS_DISPATCH_ENABLED: data.OTP_SMS_DISPATCH_ENABLED,
    OFFER_EVIDENCE_PACKET_REPOSITORY_READY: data.OFFER_EVIDENCE_PACKET_REPOSITORY_READY,
    OFFER_PUBLICATION_ENABLED: data.OFFER_PUBLICATION_ENABLED,
    OFFER_PUBLICATION_PILOT_CLUSTER:
      (["NASR_CITY_HELIOPOLIS", "NEW_CAIRO", "MAADI", "OCTOBER_ZAYED"] as const).find(
        (cluster) => cluster === data.OFFER_PUBLICATION_PILOT_CLUSTER
      ) ?? null,
  };
}

export function getServerEnv(): ServerEnv {
  if (!cachedEnv) {
    cachedEnv = validateServerEnv(process.env);
  }
  return cachedEnv;
}

export function resetServerEnvCache(): void {
  cachedEnv = null;
}
