import { test, expect, type Page } from "@playwright/test";

/**
 * A UI contract suite for the workshop terminal, in the same spirit as
 * staff-auth-ui-mocked.spec.ts: the API is intercepted so the screen's own behaviour is what
 * is under test. The endpoints themselves are covered against real PostgreSQL in
 * src/test/integration/provider-worklist.test.ts and provider-completion.test.ts.
 */

const RESERVATION = "11111111-1111-4111-8111-111111111111";
const BRANCH = "22222222-2222-4222-8222-222222222222";

function worklistBody(overrides: Record<string, unknown> = {}) {
  return {
    staff: { role: "BRANCH_ATTENDANT", providerOrganizationId: "org" },
    branches: [{ id: BRANCH, branchCode: "HELIO-01", nameEn: "Heliopolis", nameAr: "مصر الجديدة" }],
    entries: [
      {
        reservationId: RESERVATION,
        status: "CHECKED_IN",
        version: 2,
        branchId: BRANCH,
        scheduledStartAt: new Date().toISOString(),
        scheduledEndAt: new Date(Date.now() + 3_600_000).toISOString(),
        serviceNameEn: "Full synthetic oil change",
        serviceNameAr: "تغيير زيت تخليقي",
        currency: "EGP",
        customerPriceMinor: "96000",
        awaitingCode: true,
        arrivalReportable: false,
      },
    ],
    ...overrides,
  };
}

async function mockWorklist(page: Page, status = 200, body: unknown = worklistBody()) {
  await page.route("**/api/v1/provider/worklist", async (route) => {
    await route.fulfill({
      status,
      contentType: "application/json",
      body: JSON.stringify(body),
    });
  });
}

test.describe("Workshop terminal UI contract", () => {
  test("asks an unauthenticated employee to sign in, and sends them to the real login", async ({
    page,
  }) => {
    await mockWorklist(page, 401, { error: "UNAUTHENTICATED", message: "Authentication required" });
    await page.goto("/provider/terminal");

    const signIn = page.getByRole("link", { name: /sign in/i });
    await expect(signIn).toBeVisible();
    // The terminal must not invent its own login: provider staff authenticate through the
    // same phone flow as everyone else, and must land back here afterwards.
    await expect(signIn).toHaveAttribute("href", "/auth/login?returnUrl=%2Fprovider%2Fterminal");
  });

  test("shows the car on the lot with its frozen price and that a code is waiting", async ({
    page,
  }) => {
    await mockWorklist(page);
    await page.goto("/provider/terminal");

    const row = page.locator('[data-testid="terminal-row"]');
    await expect(row).toHaveCount(1);
    await expect(row).toContainText("Full synthetic oil change");
    // 96 000 piastres is 960.00 EGP. A row that renders 96000 or 96 would be a decimal bug
    // on a screen people bill from.
    await expect(row).toContainText("960.00");
    await expect(row).toContainText(/code ready/i);
  });

  test("sends the typed code and the amount in piastres, not pounds", async ({ page }) => {
    await mockWorklist(page);
    let sent: Record<string, unknown> | null = null;
    await page.route("**/api/v1/provider/complete", async (route) => {
      sent = route.request().postDataJSON();
      await route.fulfill({
        status: 200,
        contentType: "application/json",
        body: JSON.stringify({
          command: { commandId: "c", outcome: "APPLIED", httpStatus: 200 },
          reservationId: RESERVATION,
          status: "COMPLETED",
          commission: { amountMinor: "9600", currency: "EGP" },
        }),
      });
    });

    await page.goto("/provider/terminal");
    await page.locator('[data-testid="open-complete"]').click();
    await page.locator('[data-testid="completion-code"]').fill("123456");
    await page.locator('[data-testid="submit-complete"]').click();

    await expect(page.locator('[data-testid="terminal-notice"]')).toContainText(/closed/i);
    expect(sent).not.toBeNull();
    expect(sent!.confirmationCode).toBe("123456");
    expect(sent!.reservationId).toBe(RESERVATION);
    // The quoted 960.00 must reach the API as 96000 piastres, and the version must be the
    // one the row carried, not a guess.
    expect(sent!.amountPaidMinor).toBe("96000");
    expect(sent!.expectedVersion).toBe(2);
    expect(typeof sent!.commandId).toBe("string");
  });

  test("refuses to send a code that is not six digits", async ({ page }) => {
    await mockWorklist(page);
    let called = false;
    await page.route("**/api/v1/provider/complete", async (route) => {
      called = true;
      await route.fulfill({ status: 200, contentType: "application/json", body: "{}" });
    });

    await page.goto("/provider/terminal");
    await page.locator('[data-testid="open-complete"]').click();
    await page.locator('[data-testid="completion-code"]').fill("12ab3");
    await page.locator('[data-testid="submit-complete"]').click();

    // Non-digits are stripped as typed, leaving too few, and the field's own pattern stops
    // the submit. Nothing reaches the API.
    await expect(page.locator('[data-testid="completion-code"]')).toHaveValue("123");
    expect(called).toBe(false);
  });

  test("tells the employee what to do when the code is wrong", async ({ page }) => {
    await mockWorklist(page);
    await page.route("**/api/v1/provider/complete", async (route) => {
      await route.fulfill({
        status: 401,
        contentType: "application/json",
        body: JSON.stringify({
          error: "COMPLETION_CODE_INVALID",
          message: "That code is not correct.",
          command: { commandId: "c", outcome: "REJECTED", httpStatus: 401 },
        }),
      });
    });

    await page.goto("/provider/terminal");
    await page.locator('[data-testid="open-complete"]').click();
    await page.locator('[data-testid="completion-code"]').fill("000000");
    await page.locator('[data-testid="submit-complete"]').click();

    await expect(page.locator('[data-testid="terminal-notice"]')).toContainText(/not correct/i);
    // The form stays open on a rejection: the next attempt is one keystroke away, and the
    // employee has two more before the lockout.
    await expect(page.locator('[data-testid="completion-code"]')).toBeVisible();
  });

  test("explains a lockout in words a receptionist can act on", async ({ page }) => {
    await mockWorklist(page);
    await page.route("**/api/v1/provider/complete", async (route) => {
      await route.fulfill({
        status: 423,
        contentType: "application/json",
        body: JSON.stringify({
          error: "COMPLETION_CODE_LOCKED",
          message: "Too many incorrect codes; ask the customer for a new one.",
          command: { commandId: "c", outcome: "REJECTED", httpStatus: 423 },
        }),
      });
    });

    await page.goto("/provider/terminal");
    await page.locator('[data-testid="open-complete"]').click();
    await page.locator('[data-testid="completion-code"]').fill("000000");
    await page.locator('[data-testid="submit-complete"]').click();

    // The recovery is the customer revealing again, so the message must say so rather than
    // leaving the desk stuck.
    await expect(page.locator('[data-testid="terminal-notice"]')).toContainText(/new one/i);
  });

  test("submits a scanned pass as it was scanned", async ({ page }) => {
    await mockWorklist(page);
    let sent: Record<string, unknown> | null = null;
    await page.route("**/api/v1/provider/check-in", async (route) => {
      sent = route.request().postDataJSON();
      await route.fulfill({
        status: 200,
        contentType: "application/json",
        body: JSON.stringify({
          command: { commandId: "c", outcome: "APPLIED", httpStatus: 200 },
          reservationId: RESERVATION,
        }),
      });
    });

    await page.goto("/provider/terminal");
    await page.locator('[data-testid="scan-input"]').fill("wcpass:v1:sometoken");
    await page.locator('[data-testid="scan-submit"]').click();

    await expect(page.locator('[data-testid="terminal-notice"]')).toContainText(/checked in/i);
    expect(sent!.passPayload).toBe("wcpass:v1:sometoken");
  });

  test("offers the missed-arrival report only when the server says it may", async ({ page }) => {
    // The rule lives on the server, with the same function the transaction uses. The screen
    // must not second-guess it in either direction.
    await mockWorklist(
      page,
      200,
      worklistBody({
        entries: [
          {
            reservationId: RESERVATION,
            status: "CONFIRMED",
            version: 1,
            branchId: BRANCH,
            scheduledStartAt: new Date().toISOString(),
            scheduledEndAt: new Date(Date.now() + 3_600_000).toISOString(),
            serviceNameEn: "Brake pads",
            serviceNameAr: "تيل فرامل",
            currency: "EGP",
            customerPriceMinor: "96000",
            awaitingCode: false,
            arrivalReportable: false,
          },
        ],
      })
    );
    await page.goto("/provider/terminal");

    await expect(page.locator('[data-testid="report-no-arrival"]')).toHaveCount(0);
  });

  test("tells staff a report is not a cancellation before they file it", async ({ page }) => {
    // Staff who believe this frees the slot will press it expecting the slot back. It does
    // not do that, and the screen has to say so while the decision is still ahead of them.
    await mockWorklist(
      page,
      200,
      worklistBody({
        entries: [
          {
            reservationId: RESERVATION,
            status: "CONFIRMED",
            version: 1,
            branchId: BRANCH,
            scheduledStartAt: new Date(Date.now() - 1_800_000).toISOString(),
            scheduledEndAt: new Date(Date.now() + 1_800_000).toISOString(),
            serviceNameEn: "Brake pads",
            serviceNameAr: "تيل فرامل",
            currency: "EGP",
            customerPriceMinor: "96000",
            awaitingCode: false,
            arrivalReportable: true,
          },
        ],
      })
    );
    let sent: Record<string, unknown> | null = null;
    await page.route("**/api/v1/provider/arrival-failure", async (route) => {
      sent = route.request().postDataJSON();
      await route.fulfill({
        status: 201,
        contentType: "application/json",
        body: JSON.stringify({
          command: { commandId: "c", outcome: "APPLIED", httpStatus: 201 },
          reservationId: RESERVATION,
          reported: true,
          pendingOperationsReview: true,
        }),
      });
    });

    await page.goto("/provider/terminal");
    await page.locator('[data-testid="report-no-arrival"]').click();

    await expect(page.locator('[data-testid="submit-no-arrival"]')).toBeVisible();
    const panel = page.locator('[data-testid="terminal-row"] form');
    await expect(panel).toContainText(/does not cancel the booking/i);
    await expect(panel).toContainText(/grace period/i);

    await page.locator('[data-testid="no-show-note"]').fill("Waited 40 minutes");
    await page.locator('[data-testid="submit-no-arrival"]').click();

    await expect(page.locator('[data-testid="terminal-notice"]')).toContainText(/operations/i);
    expect(sent!.reservationId).toBe(RESERVATION);
    expect(sent!.expectedVersion).toBe(1);
    expect(sent!.note).toBe("Waited 40 minutes");
  });

  test("says plainly when there is nothing to do", async ({ page }) => {
    await mockWorklist(page, 200, worklistBody({ entries: [] }));
    await page.goto("/provider/terminal");

    await expect(page.locator('[data-testid="terminal-empty"]')).toBeVisible();
  });

  test("lets the workshop report a problem with a car that is there", async ({ page }) => {
    await mockWorklist(page);
    let sent: Record<string, unknown> | null = null;
    await page.route("**/api/v1/provider/complaints", (route) => {
      sent = route.request().postDataJSON();
      return route.fulfill({
        status: 201,
        contentType: "application/json",
        body: JSON.stringify({ reservationId: RESERVATION, filed: true }),
      });
    });
    await page.goto("/provider/terminal");
    await page.getByTestId("complaint-start").click();
    await page.getByTestId("complaint-category").selectOption("OVERCHARGE");
    await page.getByTestId("complaint-description").fill("The customer disputes the agreed price.");
    await page.getByTestId("complaint-submit").click();
    await expect(page.getByTestId("terminal-notice")).toContainText(/report was sent/i);
    expect(sent).toMatchObject({
      reservationId: RESERVATION,
      category: "OVERCHARGE",
      description: "The customer disputes the agreed price.",
    });
  });
});
