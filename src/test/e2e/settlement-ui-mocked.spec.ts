import { test, expect, type Page } from "@playwright/test";

const BATCH = "11111111-1111-4111-8111-111111111111";
const PROVIDER = "44444444-4444-4444-8444-444444444444";

function summary(overrides: Record<string, unknown> = {}) {
  return {
    settlementBatchId: BATCH,
    periodLabel: "2026-11",
    currency: "EGP",
    grossAmountMinor: "9600",
    adjustmentAmountMinor: "0",
    netAmountMinor: "9600",
    paidAmountMinor: "0",
    outstandingMinor: "9600",
    status: "ISSUED",
    lineItemCount: 1,
    generatedAt: new Date().toISOString(),
    settledAt: null,
    version: 1,
    provider: { id: PROVIDER, nameEn: "Orbit Auto Care", nameAr: "مركز أوربيت" },
    ...overrides,
  };
}

function detail(overrides: Record<string, unknown> = {}) {
  return {
    ...summary(),
    lineItems: [
      {
        lineItemId: "aaaaaaaa-1111-4111-8111-111111111111",
        reservationId: "bbbbbbbb-2222-4222-8222-222222222222",
        currency: "EGP",
        grossAmountMinor: "9600",
        adjustmentAmountMinor: "0",
        netAmountMinor: "9600",
        rateBps: 1000,
        accruedAt: new Date().toISOString(),
      },
    ],
    payments: [],
    ...overrides,
  };
}

async function mockList(page: Page, status: number, body: unknown) {
  await page.route("**/api/v1/staff/settlements", async (route) => {
    if (route.request().method() !== "GET") return route.fallback();
    await route.fulfill({ status, contentType: "application/json", body: JSON.stringify(body) });
  });
}

async function mockProviders(page: Page, status = 200) {
  await page.route("**/api/v1/staff/providers**", async (route) => {
    await route.fulfill({
      status,
      contentType: "application/json",
      body: JSON.stringify({
        data: [{ id: PROVIDER, nameEn: "Orbit Auto Care", nameAr: "مركز أوربيت" }],
      }),
    });
  });
}

async function mockDetail(page: Page, body: unknown) {
  await page.route(`**/api/v1/staff/settlements/${BATCH}`, async (route) => {
    await route.fulfill({
      status: 200,
      contentType: "application/json",
      body: JSON.stringify(body),
    });
  });
}

test.describe("Finance settlement console UI contract", () => {
  test("lists a statement with what is charged, paid and outstanding", async ({ page }) => {
    await mockProviders(page);
    await mockList(page, 200, { batches: [summary()] });
    await page.goto("/staff/finance/settlements");

    await expect(page.locator('[data-testid="settlement-row"]')).toHaveCount(1);
    await expect(page.locator('[data-testid="settlement-row"]')).toContainText("2026-11");
    await expect(page.locator('[data-testid="settlement-status"]')).toBeVisible();
    await expect(page.locator('[data-testid="settlement-outstanding-total"]')).toContainText(
      "96.00"
    );
  });

  test("tells a signed-in colleague without the permission, instead of bouncing them to login", async ({
    page,
  }) => {
    // A finance screen refusing an operations supervisor is the separation of duties working.
    // Sending them to a login page they are already past would hide that.
    await mockProviders(page);
    await mockList(page, 403, { error: "FORBIDDEN", message: "Insufficient permissions." });
    await page.goto("/staff/finance/settlements");

    await expect(page.locator('[data-testid="settlement-forbidden"]')).toBeVisible();
    await expect(page.locator('[data-testid="settlement-row"]')).toHaveCount(0);
  });

  test("keeps the statement list readable when the workshop directory fails", async ({ page }) => {
    // One malformed provider row can fail that endpoint for everyone. The statements are what
    // finance came here to read, and they must survive it.
    await mockProviders(page, 500);
    await mockList(page, 200, { batches: [summary()] });
    await page.goto("/staff/finance/settlements");

    await expect(page.locator('[data-testid="provider-load-error"]')).toBeVisible();
    await expect(page.locator('[data-testid="settlement-row"]')).toHaveCount(1);
  });

  test("says plainly when no statement has been issued", async ({ page }) => {
    await mockProviders(page);
    await mockList(page, 200, { batches: [] });
    await page.goto("/staff/finance/settlements");

    await expect(page.locator('[data-testid="settlement-empty"]')).toBeVisible();
  });

  test("refuses to issue a statement before a workshop and month are chosen", async ({ page }) => {
    await mockProviders(page);
    await mockList(page, 200, { batches: [] });
    await page.goto("/staff/finance/settlements");

    await page.locator('[data-testid="generate-submit"]').click();
    await expect(page.locator('[data-testid="generate-error"]')).toBeVisible();
  });

  test("surfaces the server's reason for refusing a month", async ({ page }) => {
    await mockProviders(page);
    await mockList(page, 200, { batches: [] });
    await page.route("**/api/v1/staff/settlements", async (route) => {
      if (route.request().method() !== "POST") return route.fallback();
      await route.fulfill({
        status: 425,
        contentType: "application/json",
        body: JSON.stringify({
          error: "PERIOD_NOT_CLOSED",
          message: "This month has not finished yet, so its statement cannot be final.",
        }),
      });
    });
    await page.goto("/staff/finance/settlements");

    await page.locator('[data-testid="generate-provider"]').selectOption(PROVIDER);
    await page.locator('[data-testid="generate-period"]').fill("2027-06");
    await page.locator('[data-testid="generate-submit"]').click();

    // The screen must say why, not just that it failed: "not finished yet" is actionable.
    await expect(page.locator('[data-testid="generate-error"]')).toContainText("has not finished");
  });

  test("warns when an earlier month was left unbilled", async ({ page }) => {
    await mockProviders(page);
    await mockList(page, 200, { batches: [] });
    await page.route("**/api/v1/staff/settlements", async (route) => {
      if (route.request().method() !== "POST") return route.fallback();
      await route.fulfill({
        status: 201,
        contentType: "application/json",
        body: JSON.stringify({ settlementBatchId: BATCH, unbilledBeforePeriod: 3 }),
      });
    });
    await page.goto("/staff/finance/settlements");

    await page.locator('[data-testid="generate-provider"]').selectOption(PROVIDER);
    await page.locator('[data-testid="generate-period"]').fill("2026-11");
    await page.locator('[data-testid="generate-submit"]').click();

    // Revenue on no statement at all. Not an error, but finance cannot act on what it is not told.
    await expect(page.locator('[data-testid="settlement-notice"]')).toContainText("3");
  });

  test("opens a statement and shows the jobs it bills", async ({ page }) => {
    await mockProviders(page);
    await mockList(page, 200, { batches: [summary()] });
    await mockDetail(page, detail());
    await page.goto("/staff/finance/settlements");

    await page.locator('[data-testid="settlement-open"]').click();
    await expect(page.locator('[data-testid="settlement-detail"]')).toBeVisible();
    await expect(page.locator('[data-testid="settlement-line"]')).toHaveCount(1);
    await expect(page.locator('[data-testid="settlement-no-payments"]')).toBeVisible();
  });

  test("shows a reversed job charged and credited rather than hiding it", async ({ page }) => {
    await mockProviders(page);
    await mockList(page, 200, {
      batches: [
        summary({ netAmountMinor: "0", adjustmentAmountMinor: "9600", outstandingMinor: "0" }),
      ],
    });
    await mockDetail(
      page,
      detail({
        adjustmentAmountMinor: "9600",
        netAmountMinor: "0",
        lineItems: [
          {
            lineItemId: "aaaaaaaa-1111-4111-8111-111111111111",
            reservationId: "bbbbbbbb-2222-4222-8222-222222222222",
            currency: "EGP",
            grossAmountMinor: "9600",
            adjustmentAmountMinor: "9600",
            netAmountMinor: "0",
            rateBps: 1000,
            accruedAt: new Date().toISOString(),
          },
        ],
      })
    );
    await page.goto("/staff/finance/settlements");

    await page.locator('[data-testid="settlement-open"]').click();
    await expect(page.locator('[data-testid="settlement-line-credit"]')).toBeVisible();
  });

  test("refuses a mistyped payment amount before sending it", async ({ page }) => {
    // This figure is reconciled against money in a bank account, so a typo must not travel.
    await mockProviders(page);
    await mockList(page, 200, { batches: [summary()] });
    await mockDetail(page, detail());
    await page.goto("/staff/finance/settlements");

    await page.locator('[data-testid="settlement-open"]').click();
    await page.locator('[data-testid="payment-amount"]').fill("ninety six");
    await page.locator('[data-testid="payment-reference"]').fill("BANK-1");
    await page.locator('[data-testid="payment-submit"]').click();

    await expect(page.locator('[data-testid="payment-error"]')).toBeVisible();
  });

  test("requires a bank reference with a payment", async ({ page }) => {
    await mockProviders(page);
    await mockList(page, 200, { batches: [summary()] });
    await mockDetail(page, detail());
    await page.goto("/staff/finance/settlements");

    await page.locator('[data-testid="settlement-open"]').click();
    await page.locator('[data-testid="payment-amount"]').fill("96.00");
    await page.locator('[data-testid="payment-submit"]').click();

    await expect(page.locator('[data-testid="payment-error"]')).toBeVisible();
  });

  test("names the outstanding balance when the server refuses an overpayment", async ({ page }) => {
    await mockProviders(page);
    await mockList(page, 200, { batches: [summary()] });
    await mockDetail(page, detail());
    await page.route(`**/api/v1/staff/settlements/${BATCH}/payments`, async (route) => {
      await route.fulfill({
        status: 409,
        contentType: "application/json",
        body: JSON.stringify({
          error: "OVERPAYMENT",
          message:
            "That is more than is outstanding. 9600 minor units remain on statement 2026-11.",
        }),
      });
    });
    await page.goto("/staff/finance/settlements");

    await page.locator('[data-testid="settlement-open"]').click();
    await page.locator('[data-testid="payment-amount"]').fill("500.00");
    await page.locator('[data-testid="payment-reference"]').fill("BANK-9");
    await page.locator('[data-testid="payment-submit"]').click();

    await expect(page.locator('[data-testid="payment-error"]')).toContainText("9600");
  });

  test("offers no payment form on a statement already paid in full", async ({ page }) => {
    await mockProviders(page);
    await mockList(page, 200, {
      batches: [summary({ status: "SETTLED", paidAmountMinor: "9600", outstandingMinor: "0" })],
    });
    await mockDetail(
      page,
      detail({
        status: "SETTLED",
        paidAmountMinor: "9600",
        outstandingMinor: "0",
        settledAt: new Date().toISOString(),
        payments: [
          {
            paymentId: "cccccccc-3333-4333-8333-333333333333",
            amountMinor: "9600",
            currency: "EGP",
            reference: "BANK-PAID",
            receivedAt: new Date().toISOString(),
          },
        ],
      })
    );
    await page.goto("/staff/finance/settlements");

    await page.locator('[data-testid="settlement-open"]').click();
    await expect(page.locator('[data-testid="settlement-settled"]')).toBeVisible();
    await expect(page.locator('[data-testid="payment-submit"]')).toHaveCount(0);
    await expect(page.locator('[data-testid="settlement-payment"]')).toHaveCount(1);
  });
});

test.describe("Carried credit on a statement", () => {
  test("names the part of a credit that reverses an earlier, closed statement", async ({
    page,
  }) => {
    await mockProviders(page);
    await mockList(page, 200, { batches: [summary({ adjustmentAmountMinor: "2500" })] });
    await mockDetail(page, detail({ adjustmentAmountMinor: "2500", carriedCreditMinor: "2500" }));
    await page.goto("/staff/finance/settlements");
    await page.locator('[data-testid="settlement-open"]').first().click();

    const carried = page.locator('[data-testid="settlement-carried-credit"]');
    await expect(carried).toBeVisible();
    await expect(carried).toContainText("25.00");
  });

  test("shows no carried line when the credit is a reversal of this period's own work", async ({
    page,
  }) => {
    await mockProviders(page);
    await mockList(page, 200, { batches: [summary({ adjustmentAmountMinor: "2500" })] });
    await mockDetail(page, detail({ adjustmentAmountMinor: "2500", carriedCreditMinor: "0" }));
    await page.goto("/staff/finance/settlements");
    await page.locator('[data-testid="settlement-open"]').first().click();

    await expect(page.locator('[data-testid="settlement-carried-credit"]')).toHaveCount(0);
  });
});

test.describe("Workshop statement UI contract", () => {
  async function mockOwn(page: Page, status: number, body: unknown) {
    await page.route("**/api/v1/provider/statements", async (route) => {
      await route.fulfill({ status, contentType: "application/json", body: JSON.stringify(body) });
    });
  }

  test("shows the workshop what it owes in total", async ({ page }) => {
    await mockOwn(page, 200, {
      statements: [summary()],
      totalOutstandingMinor: "9600",
    });
    await page.goto("/provider/statements");

    await expect(page.locator('[data-testid="statements-outstanding"]')).toContainText("96.00");
    await expect(page.locator('[data-testid="statement-row"]')).toHaveCount(1);
  });

  test("tells the workshop about a credit it is owed but has not been given", async ({ page }) => {
    // The case this panel exists for: a job reversed after its statement closed, where the
    // period since has not charged enough to absorb the credit. Before it, the workshop was
    // short with nothing on any screen to say so.
    await mockOwn(page, 200, {
      statements: [summary()],
      totalOutstandingMinor: "9600",
      pendingCreditMinor: "2500",
    });
    await page.goto("/provider/statements");

    const pending = page.locator('[data-testid="statements-pending-credit"]');
    await expect(pending).toBeVisible();
    await expect(pending).toContainText("25.00");
    await expect(pending).toContainText(/next statement/i);
  });

  test("shows no credit panel when nothing is owed back, which is the normal case", async ({
    page,
  }) => {
    await mockOwn(page, 200, {
      statements: [summary()],
      totalOutstandingMinor: "9600",
      pendingCreditMinor: "0",
    });
    await page.goto("/provider/statements");

    await expect(page.locator('[data-testid="statements-outstanding"]')).toBeVisible();
    await expect(page.locator('[data-testid="statements-pending-credit"]')).toHaveCount(0);
  });

  test("says plainly when nothing has been billed yet", async ({ page }) => {
    await mockOwn(page, 200, { statements: [], totalOutstandingMinor: "0" });
    await page.goto("/provider/statements");

    await expect(page.locator('[data-testid="statements-empty"]')).toBeVisible();
  });

  test("explains a refusal in place rather than redirecting", async ({ page }) => {
    await mockOwn(page, 403, { error: "FORBIDDEN", message: "No workshop membership." });
    await page.goto("/provider/statements");

    await expect(page.locator('[data-testid="statements-forbidden"]')).toBeVisible();
  });

  test("offers the workshop no way to change a statement", async ({ page }) => {
    // Read-only by design: a workshop disputing a figure has the complaint route. Letting it
    // edit the ledger would make the record an argument.
    await mockOwn(page, 200, { statements: [summary()], totalOutstandingMinor: "9600" });
    await page.goto("/provider/statements");

    await expect(page.locator('[data-testid="payment-submit"]')).toHaveCount(0);
    await expect(page.locator('[data-testid="generate-submit"]')).toHaveCount(0);
  });
});
