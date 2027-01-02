import { expect, test, type Page } from "@playwright/test";

/**
 * The operations complaints screen with the API intercepted. The endpoints are covered against
 * real PostgreSQL in src/test/integration/dispute.test.ts, which also checks that their answer
 * has the shape this screen reads.
 */

const VISIT = "11111111-1111-4111-8111-111111111111";
const CASE = "22222222-2222-4222-8222-222222222222";
const REASON = "The workshop's photographs show the work was finished.";

const visit = (overrides: Record<string, unknown> = {}) => ({
  status: "CHECKED_IN",
  version: 2,
  scheduledStartAt: "2027-01-04T08:00:00.000Z",
  snapshot: {
    titleEn: "Oil change",
    titleAr: "تغيير الزيت",
    currency: "EGP",
    customerPriceMinor: "96000",
    branchNameEn: "Heliopolis branch",
    branchNameAr: "فرع مصر الجديدة",
    branchContactPhone: "+201000000000",
  },
  ...overrides,
});
const fromCustomer = {
  id: "33333333-3333-4333-8333-333333333333",
  raisedBy: "CUSTOMER",
  category: "QUALITY",
  description: "The brake noise is exactly as it was.",
  filedAt: "2027-01-04T09:00:00.000Z",
};
const fromWorkshop = {
  id: "44444444-4444-4444-8444-444444444444",
  raisedBy: "PROVIDER_STAFF",
  category: "OTHER",
  description: "The customer refused the recommended part.",
  filedAt: "2027-01-04T09:10:00.000Z",
};
const pending = (overrides: Record<string, unknown> = {}) => ({
  pendingComplaints: [fromCustomer, fromWorkshop].map((account) => ({
    ...account,
    reservationId: VISIT,
    reservation: visit(overrides),
  })),
  openCases: [],
});
const opened = {
  pendingComplaints: [],
  openCases: [
    {
      id: CASE,
      reservationId: VISIT,
      openedAt: "2027-01-04T10:00:00.000Z",
      reservation: visit({
        status: "DISPUTED",
        version: 3,
        disputeComplaints: [fromCustomer, fromWorkshop],
      }),
    },
  ],
};
const empty = { pendingComplaints: [], openCases: [] };

/** Serves the queue, which a test changes as its actions take effect. */
async function serveQueue(page: Page, first: unknown, status = 200) {
  const queue = { body: first };
  await page.route("**/api/v1/staff/disputes", (route) =>
    route.fulfill({ status, contentType: "application/json", body: JSON.stringify(queue.body) })
  );
  return queue;
}

test.describe("Operations complaints UI contract", () => {
  test("shows both sides of one visit together, and opens a case only after asking", async ({
    page,
  }) => {
    const queue = await serveQueue(page, pending());
    let sent: unknown = null;
    await page.route(`**/api/v1/staff/reservations/${VISIT}/dispute`, (route) => {
      sent = route.request().postDataJSON();
      queue.body = opened;
      return route.fulfill({ status: 201, contentType: "application/json", body: "{}" });
    });
    await page.goto("/staff/ops/disputes");

    const card = page.getByTestId("pending-visit");
    await expect(card).toHaveCount(1);
    await expect(card.getByTestId("complaint-account")).toHaveCount(2);
    await expect(card).toContainText("The brake noise is exactly as it was.");
    await expect(card).toContainText("The customer refused the recommended part.");
    await expect(card).toContainText("960.00");

    await page.getByTestId("dispute-open").click();
    await expect(page.getByTestId("dispute-confirm")).toContainText(/stop working/i);
    expect(sent).toBeNull();
    await page.getByTestId("dispute-confirm-yes").click();
    await expect(page.getByTestId("open-case")).toHaveCount(1);
    expect(sent).toEqual({ expectedVersion: 2 });
    // Whoever decides the case can still read what each side said.
    await expect(page.getByTestId("open-case").getByTestId("complaint-account")).toHaveCount(2);
  });

  test("records a decision only with an outcome and a reason", async ({ page }) => {
    const queue = await serveQueue(page, opened);
    let sent: unknown = null;
    await page.route(`**/api/v1/staff/reservations/${VISIT}/dispute/resolve`, (route) => {
      sent = route.request().postDataJSON();
      queue.body = empty;
      return route.fulfill({ contentType: "application/json", body: "{}" });
    });
    await page.goto("/staff/ops/disputes");

    await expect(page.getByTestId("decision-submit")).toBeDisabled();
    await page.getByTestId("decision-RESOLVED_COMPLETED").check();
    await page.getByTestId("decision-note").fill("Too short");
    await expect(page.getByTestId("decision-submit")).toBeDisabled();
    await page.getByTestId("decision-note").fill(REASON);
    await page.getByTestId("decision-submit").click();
    await expect(page.getByTestId("disputes-notice")).toContainText(/decision recorded/i);
    await expect(page.getByTestId("open-case")).toHaveCount(0);
    expect(sent).toEqual({
      expectedVersion: 3,
      outcome: "RESOLVED_COMPLETED",
      resolutionNote: REASON,
    });
  });

  test("offers only closing once the car has left", async ({ page }) => {
    const queue = await serveQueue(page, pending({ status: "COMPLETED", version: 3 }));
    await page.route(`**/api/v1/staff/reservations/${VISIT}/dispute/dismiss`, (route) => {
      expect(route.request().postDataJSON()).toEqual({ expectedVersion: 3 });
      queue.body = empty;
      return route.fulfill({ contentType: "application/json", body: "{}" });
    });
    await page.goto("/staff/ops/disputes");

    await expect(page.getByTestId("visit-over")).toBeVisible();
    await expect(page.getByTestId("dispute-open")).toHaveCount(0);
    await page.getByTestId("dispute-dismiss").click();
    await page.getByTestId("dispute-confirm-yes").click();
    await expect(page.getByTestId("disputes-notice")).toContainText(/booking is unchanged/i);
    await expect(page.getByTestId("pending-visit")).toHaveCount(0);
  });

  test("does not call a lost answer a failure, and reloads the list", async ({ page }) => {
    const queue = await serveQueue(page, opened);
    await page.route(`**/api/v1/staff/reservations/${VISIT}/dispute/resolve`, (route) => {
      // The decision was recorded, but its answer never arrived.
      queue.body = empty;
      return route.abort();
    });
    await page.goto("/staff/ops/disputes");
    await page.getByTestId("decision-RESOLVED_CANCELLED").check();
    await page.getByTestId("decision-note").fill(REASON);
    await page.getByTestId("decision-submit").click();
    await expect(page.getByTestId("disputes-problem")).toContainText(/could not confirm/i);
    await expect(page.getByTestId("open-case")).toHaveCount(0);
  });

  test("explains a booking that changed underneath", async ({ page }) => {
    await serveQueue(page, pending());
    await page.route(`**/api/v1/staff/reservations/${VISIT}/dispute`, (route) =>
      route.fulfill({
        status: 409,
        contentType: "application/json",
        body: JSON.stringify({ error: "VERSION_CONFLICT", message: "Changed." }),
      })
    );
    await page.goto("/staff/ops/disputes");
    await page.getByTestId("dispute-open").click();
    await page.getByTestId("dispute-confirm-yes").click();
    await expect(page.getByTestId("disputes-problem")).toContainText(/changed while/i);
  });

  test("tells a colleague without the permission, and never shows a failure as empty", async ({
    page,
  }) => {
    await serveQueue(page, { error: "FORBIDDEN" }, 403);
    await page.goto("/staff/ops/disputes");
    await expect(page.getByTestId("disputes-forbidden")).toBeVisible();

    await page.unroute("**/api/v1/staff/disputes");
    await serveQueue(page, { error: "INTERNAL_ERROR" }, 500);
    await page.goto("/staff/ops/disputes");
    await expect(page.getByTestId("disputes-load-failed")).toBeVisible();
    await expect(page.getByTestId("pending-complaints")).toHaveCount(0);
  });

  test("reads right to left in Arabic without overflowing", async ({ page }) => {
    await serveQueue(page, { ...opened, pendingComplaints: pending().pendingComplaints });
    await page.addInitScript(() => localStorage.setItem("waffarha_demo_locale", "ar"));
    await page.goto("/staff/ops/disputes");
    await expect(page.locator("html")).toHaveAttribute("dir", "rtl");
    await expect(page.getByTestId("open-case")).toContainText("تغيير الزيت");
    await expect(page.getByTestId("decision-form")).toContainText("القرار");
    await expect(page.locator("body")).not.toContainText(/ops\.disputes|complaint\.category/);
    expect(
      await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)
    ).toBe(true);
  });
});
