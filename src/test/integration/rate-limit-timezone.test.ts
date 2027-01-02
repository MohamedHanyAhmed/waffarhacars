/**
 * The limiter stores UTC in columns without a time zone. Were it to compare them with the
 * database session's own clock, a server set to Cairo would treat every window as already over
 * and never refuse anyone.
 */
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import crypto from "node:crypto";
import { disconnectDb, getPrisma } from "@/lib/db";
import { resetServerEnvCache } from "@/lib/env";
import { checkRateLimit, peekRateLimit } from "@/lib/rate-limit";
import {
  databaseUrl,
  setupIntegrationWorld,
  teardownIntegrationWorld,
} from "./helpers/reservation-world";

describe.each(["Africa/Cairo", "America/New_York"])(
  "Rate limits with the database in %s",
  (zone) => {
    beforeAll(async () => {
      await setupIntegrationWorld();
      await disconnectDb();
      const url = new URL(databaseUrl);
      url.searchParams.set("options", `-c TimeZone=${zone}`);
      process.env.DATABASE_URL = url.toString();
      resetServerEnvCache();
    });
    afterAll(teardownIntegrationWorld);

    it("still counts within a window and starts again after it", async () => {
      const [setting] = await getPrisma().$queryRaw<Array<{ zone: string }>>`
      SELECT current_setting('TimeZone') AS zone
    `;
      expect(setting.zone).toBe(zone);

      const key = `timezone_${crypto.randomUUID()}`;
      expect((await checkRateLimit(key, 1, 60)).allowed).toBe(true);
      expect((await peekRateLimit(key, 1)).allowed).toBe(false);
      const refused = await checkRateLimit(key, 1, 60);
      expect(refused.allowed).toBe(false);
      expect(refused.retryAfterSeconds).toBeLessThanOrEqual(60);

      await getPrisma().rateLimitBucket.update({
        where: { key },
        data: { expireAt: new Date(Date.now() - 1000) },
      });
      expect((await checkRateLimit(key, 1, 60)).allowed).toBe(true);
    });
  }
);
