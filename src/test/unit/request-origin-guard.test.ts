import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";

const src = path.resolve(import.meta.dirname, "../..");
const read = (file: string) => readFileSync(path.join(src, file), "utf8");

/** Shared wrappers that refuse a foreign origin for every method but GET. */
const WRAPPERS = {
  withReservationApi: "lib/reservation/http.ts",
  withVehicleApi: "lib/vehicle/service.ts",
  withOfferApi: "lib/offer/http.ts",
  fitmentApi: "lib/fitment/shared.ts",
};
const GUARD = new RegExp(
  `\\b(validateRequestOrigin|assertTrustedOrigin|${Object.keys(WRAPPERS).join("|")})\\(`
);

describe("Requests that change something", () => {
  it("are checked for where they came from in every route", () => {
    const routes = readdirSync(path.join(src, "app/api/v1"), {
      recursive: true,
      encoding: "utf8",
    }).filter((file) => path.basename(file) === "route.ts");

    const handlers = routes.flatMap((file) =>
      read(path.join("app/api/v1", file))
        .split(/^export /m)
        .slice(1)
        .filter((code) => /^(async function|const) (POST|PUT|PATCH|DELETE)\b/.test(code))
        .map((code) => ({ file, code }))
    );
    // Guards the search itself: a pattern that stopped matching would otherwise pass.
    expect(handlers.length).toBeGreaterThan(40);

    expect(handlers.filter(({ code }) => !GUARD.test(code)).map(({ file }) => file)).toEqual([]);
  });

  it("are checked inside each shared wrapper", () => {
    for (const file of Object.values(WRAPPERS)) {
      expect(read(file)).toContain("!validateRequestOrigin(req).valid");
    }
  });
});
