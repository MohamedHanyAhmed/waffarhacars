import { test, expect, type Page } from "@playwright/test";

/**
 * The customer half of the completion handshake. The API is intercepted so the screen's own
 * behaviour is what is under test; the endpoints themselves are covered against real
 * PostgreSQL in src/test/integration/provider-completion.test.ts and reservation.test.ts.
 */

const RESERVATION = "33333333-3333-4333-8333-333333333333";

function reservation(overrides: Record<string, unknown> = {}) {
  return {
    id: RESERVATION,
    status: "CHECKED_IN",
    version: 2,
    scheduledStartAt: new Date().toISOString(),
    scheduledEndAt: new Date(Date.now() + 3_600_000).toISOString(),
    branch: {
      id: "44444444-4444-4444-8444-444444444444",
      nameEn: "Orbit Auto Care Heliopolis",
      nameAr: "أوربت لرعاية السيارات مصر الجديدة",
      streetAddressEn: "12 Baghdad Street",
      streetAddressAr: "١٢ شارع بغداد",
      contactPhone: "+20100000000",
    },
    snapshot: {
      serviceNameEn: "Full synthetic oil change",
      serviceNameAr: "تغيير زيت تخليقي",
      titleEn: "Oil change",
      titleAr: "تغيير الزيت",
      currency: "EGP",
      customerPriceMinor: "96000",
      normalPriceMinor: "120000",
    },
    ...overrides,
  };
}

async function mockList(page: Page, status = 200, body: unknown = { data: [reservation()] }) {
  await page.route("**/api/v1/reservations", async (route) => {
    await route.fulfill({ status, contentType: "application/json", body: JSON.stringify(body) });
  });
}

test.describe("Customer reservations UI contract", () => {
  test("asks an unauthenticated customer to sign in and come back here", async ({ page }) => {
    await mockList(page, 401, { error: "UNAUTHENTICATED", message: "Authentication required" });
    await page.goto("/reservations");

    const signIn = page.getByRole("link", { name: /sign in/i });
    await expect(signIn).toBeVisible();
    await expect(signIn).toHaveAttribute("href", "/auth/login?returnUrl=%2Freservations");
  });

  test("shows the booking with its price and where to go", async ({ page }) => {
    await mockList(page);
    await page.goto("/reservations");

    const card = page.locator('[data-testid="reservation-card"]');
    await expect(card).toHaveCount(1);
    await expect(card).toContainText("Full synthetic oil change");
    // 96 000 piastres is 960.00. The customer is about to hand over this amount.
    await expect(card).toContainText("960.00");
    // Without the address the screen cannot tell them which door to walk through.
    await expect(card).toContainText("Orbit Auto Care Heliopolis");
    await expect(card).toContainText("12 Baghdad Street");
  });

  test("reveals the six-digit code and counts down to its expiry", async ({ page }) => {
    await mockList(page);
    await page.route(`**/api/v1/reservations/${RESERVATION}/completion-code`, async (route) => {
      await route.fulfill({
        status: 201,
        contentType: "application/json",
        body: JSON.stringify({
          command: { commandId: "c", outcome: "APPLIED", httpStatus: 201 },
          reservationId: RESERVATION,
          completionCode: {
            code: "408215",
            expiresAt: new Date(Date.now() + 15 * 60_000).toISOString(),
          },
        }),
      });
    });

    await page.goto("/reservations");
    await page.locator('[data-testid="show-code"]').click();

    await expect(page.locator('[data-testid="completion-code-display"]')).toHaveText("408215");
    // The countdown must appear and must not be mistaken for an expiry: a code issued one
    // second ago showing "expired" would send the customer back to the desk for nothing.
    await expect(page.locator('[data-testid="code-countdown"]')).toBeVisible();
    await expect(page.locator('[data-testid="code-countdown"]')).toContainText(/1[0-4]:\d\d/);
    await expect(page.locator('[data-testid="code-expired"]')).toHaveCount(0);
  });

  test("says a code has expired rather than leaving a dead number on screen", async ({ page }) => {
    await mockList(page);
    await page.route(`**/api/v1/reservations/${RESERVATION}/completion-code`, async (route) => {
      await route.fulfill({
        status: 201,
        contentType: "application/json",
        body: JSON.stringify({
          command: { commandId: "c", outcome: "APPLIED", httpStatus: 201 },
          reservationId: RESERVATION,
          completionCode: {
            code: "408215",
            expiresAt: new Date(Date.now() - 1_000).toISOString(),
          },
        }),
      });
    });

    await page.goto("/reservations");
    await page.locator('[data-testid="show-code"]').click();

    await expect(page.locator('[data-testid="code-expired"]')).toBeVisible();
    await expect(page.locator('[data-testid="code-countdown"]')).toHaveCount(0);
  });

  test("does not offer the code before the car is checked in", async ({ page }) => {
    // There is nothing to confirm yet, and a code read out early could close a job that never
    // happened. The arrival pass is what this stage needs.
    await mockList(page, 200, { data: [reservation({ status: "CONFIRMED", version: 1 })] });
    await page.goto("/reservations");

    await expect(page.locator('[data-testid="show-code"]')).toHaveCount(0);
    await expect(page.locator('[data-testid="show-pass"]')).toBeVisible();
  });

  test("renders a real scannable QR for the arrival pass, with a spoken fallback", async ({
    page,
  }) => {
    await mockList(page, 200, { data: [reservation({ status: "CONFIRMED", version: 1 })] });
    await page.route(`**/api/v1/reservations/${RESERVATION}/pass`, async (route) => {
      await route.fulfill({
        status: 200,
        contentType: "application/json",
        body: JSON.stringify({
          command: { commandId: "c", outcome: "APPLIED", httpStatus: 200 },
          reservationId: RESERVATION,
          pass: {
            payload: "wcpass:v1:abcdef0123456789",
            fallbackCode: "WC-7492",
            validUntil: new Date(Date.now() + 7_200_000).toISOString(),
          },
        }),
      });
    });

    await page.goto("/reservations");
    await page.locator('[data-testid="show-pass"]').click();

    // A real QR matrix, not a placeholder: a scanner has to be able to read this.
    const qr = page.locator('[data-testid="pass-qr"]');
    await expect(qr).toBeVisible();
    expect(await qr.locator("rect").count()).toBeGreaterThan(50);
    await expect(page.locator('[data-testid="fallback-code"]')).toHaveText("WC-7492");
  });

  test("warns that a new pass retires the old one before it is tapped", async ({ page }) => {
    // The warning has to be readable before the decision, not after: a customer at the
    // counter holding a pass the scanner has just stopped recognising is the failure.
    await mockList(page, 200, { data: [reservation({ status: "CONFIRMED", version: 1 })] });
    await page.goto("/reservations");

    await expect(page.locator('[data-testid="reservation-card"]')).toContainText(
      /retires the previous one/i
    );
  });

  test("admits plainly when a replay returns no code", async ({ page }) => {
    // The plaintext exists once. A success carrying nothing is a replay, and saying so beats
    // a blank card or a spinner that never resolves.
    await mockList(page);
    await page.route(`**/api/v1/reservations/${RESERVATION}/completion-code`, async (route) => {
      await route.fulfill({
        status: 201,
        contentType: "application/json",
        body: JSON.stringify({
          command: { commandId: "c", outcome: "APPLIED", httpStatus: 201 },
          reservationId: RESERVATION,
          completionCode: null,
        }),
      });
    });

    await page.goto("/reservations");
    await page.locator('[data-testid="show-code"]').click();

    await expect(page.locator('[data-testid="reservations-error"]')).toContainText(
      /already issued/i
    );
    await expect(page.locator('[data-testid="completion-code-display"]')).toHaveCount(0);
  });

  test("shows a closed visit as closed, with nothing left to reveal", async ({ page }) => {
    await mockList(page, 200, { data: [reservation({ status: "COMPLETED", version: 3 })] });
    await page.goto("/reservations");

    await expect(page.locator('[data-testid="reservation-closed"]')).toBeVisible();
    await expect(page.locator('[data-testid="show-code"]')).toHaveCount(0);
    await expect(page.locator('[data-testid="show-pass"]')).toHaveCount(0);
  });

  test("points a customer with no bookings at the offers", async ({ page }) => {
    await mockList(page, 200, { data: [] });
    await page.goto("/reservations");

    await expect(page.locator('[data-testid="reservations-empty"]')).toBeVisible();
    // The real offers, not the demo's /results, which production answers with a 404.
    await expect(page.getByRole("link", { name: /browse offers/i })).toHaveAttribute(
      "href",
      "/customer/offers"
    );
  });

  test("cancels a booking only after asking, using the version on screen", async ({ page }) => {
    let status = "CONFIRMED";
    await page.route("**/api/v1/reservations", (route) =>
      route.fulfill({
        contentType: "application/json",
        body: JSON.stringify({ data: [reservation({ status, version: 1 })] }),
      })
    );
    await page.route(`**/api/v1/reservations/${RESERVATION}/cancel`, (route) => {
      expect(route.request().postDataJSON()).toMatchObject({ expectedVersion: 1 });
      status = "CANCELLED";
      return route.fulfill({
        contentType: "application/json",
        body: JSON.stringify({
          command: { commandId: "c", outcome: "APPLIED", httpStatus: 200 },
          reservationId: RESERVATION,
          pass: null,
        }),
      });
    });
    await page.goto("/reservations");
    await page.getByTestId("cancel-booking").click();
    expect(status).toBe("CONFIRMED");
    await page.getByTestId("cancel-confirm").click();
    await expect(page.getByTestId("reservation-cancelled")).toBeVisible();
    await expect(page.getByTestId("show-pass")).toHaveCount(0);
  });

  test("does not offer to cancel once the car is at the workshop", async ({ page }) => {
    await mockList(page);
    await page.goto("/reservations");
    await expect(page.getByTestId("show-code")).toBeVisible();
    await expect(page.getByTestId("cancel-booking")).toHaveCount(0);
  });

  test("reports a problem while the car is at the workshop, once", async ({ page }) => {
    const reports: Array<Record<string, string>> = [];
    let onFile = false;
    await page.route("**/api/v1/reservations", (route) =>
      route.fulfill({
        contentType: "application/json",
        body: JSON.stringify({
          data: [reservation({ disputeComplaints: onFile ? [{ id: RESERVATION }] : [] })],
        }),
      })
    );
    await page.route(`**/api/v1/reservations/${RESERVATION}/complaints`, (route) => {
      reports.push(route.request().postDataJSON());
      // The first answer is lost, so the customer has to try again.
      if (reports.length === 1) return route.abort();
      onFile = true;
      return route.fulfill({
        status: 201,
        contentType: "application/json",
        body: JSON.stringify({ reservationId: RESERVATION, filed: true }),
      });
    });
    await page.goto("/reservations");
    await page.getByTestId("complaint-start").click();
    await expect(page.getByTestId("complaint-submit")).toBeDisabled();
    await page.getByTestId("complaint-category").selectOption("QUALITY");
    await page.getByTestId("complaint-description").fill("The noise is still there.");
    await page.getByTestId("complaint-submit").click();
    await expect(page.getByTestId("complaint-problem")).toContainText(/not be sent twice/i);
    await page.getByTestId("complaint-submit").click();
    await expect(page.getByTestId("complaint-filed")).toBeVisible();
    await expect(page.getByTestId("complaint-start")).toHaveCount(0);
    expect(reports[1]).toEqual(reports[0]);
    expect(reports[0]).toMatchObject({ reservationId: RESERVATION, category: "QUALITY" });
  });

  test("tells the customer when operations is reviewing the visit", async ({ page }) => {
    await mockList(page, 200, { data: [reservation({ status: "DISPUTED", version: 3 })] });
    await page.goto("/reservations");
    await expect(page.getByTestId("reservation-dispute")).toContainText(/operations is reviewing/i);
    await expect(page.getByTestId("show-code")).toHaveCount(0);
    await expect(page.getByTestId("complaint-start")).toHaveCount(0);
  });
});
