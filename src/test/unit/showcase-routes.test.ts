import { describe, it, expect } from "vitest";
import {
  PRODUCTION_ROOT_REDIRECT,
  SHOWCASE_ROUTE_PREFIXES,
  isShowcaseEnabled,
  isShowcaseOnlyPath,
} from "@/lib/showcase-routes";

describe("Showcase route manifest", () => {
  describe("isShowcaseEnabled", () => {
    it("disables the showcase only for the exact production profile", () => {
      expect(isShowcaseEnabled("production")).toBe(false);
    });

    it("keeps the showcase enabled for the showcase profile", () => {
      expect(isShowcaseEnabled("showcase")).toBe(true);
    });

    it("keeps the showcase enabled when the profile is absent or unrecognized", () => {
      // The validated env schema rejects unknown profiles; this helper is read by the
      // Edge middleware before that validation, so it must not treat an unexpected
      // value as production and 404 the demo in a local or preview build.
      expect(isShowcaseEnabled(undefined)).toBe(true);
      expect(isShowcaseEnabled("")).toBe(true);
      expect(isShowcaseEnabled("Production")).toBe(true);
    });
  });

  describe("isShowcaseOnlyPath", () => {
    it("matches the showcase landing page", () => {
      expect(isShowcaseOnlyPath("/")).toBe(true);
    });

    it("matches every declared prefix, exactly and as a parent segment", () => {
      for (const prefix of SHOWCASE_ROUTE_PREFIXES) {
        expect(isShowcaseOnlyPath(prefix)).toBe(true);
        expect(isShowcaseOnlyPath(`${prefix}/anything`)).toBe(true);
      }
    });

    it("matches the demo portals that shadow real staff surfaces", () => {
      expect(isShowcaseOnlyPath("/sales/new-offer")).toBe(true);
      expect(isShowcaseOnlyPath("/ops/approvals")).toBe(true);
      expect(isShowcaseOnlyPath("/provider/check-in")).toBe(true);
      expect(isShowcaseOnlyPath("/provider/complete")).toBe(true);
      expect(isShowcaseOnlyPath("/reserve/offer-uuid")).toBe(true);
      expect(isShowcaseOnlyPath("/my-reservations/id/completed")).toBe(true);
    });

    it("never matches the authenticated staff surfaces", () => {
      expect(isShowcaseOnlyPath("/staff")).toBe(false);
      expect(isShowcaseOnlyPath("/staff/offers/new")).toBe(false);
      expect(isShowcaseOnlyPath("/staff/ops/queue")).toBe(false);
      expect(isShowcaseOnlyPath("/staff/login")).toBe(false);
    });

    it("never matches the authenticated workshop surfaces beside the demo ones", () => {
      expect(isShowcaseOnlyPath("/provider/terminal")).toBe(false);
      expect(isShowcaseOnlyPath("/provider/statements")).toBe(false);
    });

    it("never matches the real customer surface or the API", () => {
      expect(isShowcaseOnlyPath("/customer")).toBe(false);
      expect(isShowcaseOnlyPath("/customer/offers")).toBe(false);
      expect(isShowcaseOnlyPath(PRODUCTION_ROOT_REDIRECT)).toBe(false);
      expect(isShowcaseOnlyPath("/api/v1/offers")).toBe(false);
      expect(isShowcaseOnlyPath("/auth/login")).toBe(false);
    });

    it("matches on segment boundaries, not bare string prefixes", () => {
      // A future "/salesforce-webhook" must not be caught by the "/sales" prefix.
      expect(isShowcaseOnlyPath("/salesforce-webhook")).toBe(false);
      expect(isShowcaseOnlyPath("/operations")).toBe(false);
      expect(isShowcaseOnlyPath("/offerings")).toBe(false);
      expect(isShowcaseOnlyPath("/providers-directory")).toBe(false);
    });
  });
});
