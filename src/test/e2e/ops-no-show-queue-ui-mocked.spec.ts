import { test, expect, type Page } from "@playwright/test";

const RESERVATION = "11111111-1111-4111-8111-111111111111";
const REPORT = "22222222-2222-4222-8222-222222222222";

function entry(overrides: Record<string, unknown> = {}) {
  return {
    id: REPORT,
    reservationId: RESERVATION,
    branchId: "33333333-3333-4333-8333-333333333333",
    providerOrganizationId: "44444444-4444-4444-8444-444444444444",
    note: "Waited 40 minutes",
    reportedAt: new Date(Date.now() - 3_600_000).toISOString(),
    reportedByUserId: "55555555-5555-4555-8555-555555555555",
    reservation: {
      status: "CONFIRMED",
      version: 1,
      scheduledStartAt: new Date(Date.now() - 7_200_000).toISOString(),
      scheduledEndAt: new Date(Date.now() - 5_400_000).toISOString(),
    },
    eligibleAt: new Date(Date.now() - 1_800_000).toISOString(),
    eligibleNow: true,
    ...overrides,
  };
}

async function mockQueue(page: Page, status: number, body: unknown) {
  await page.route("**/api/v1/staff/arrival-failures", async (route) => {
    await route.fulfill({
      status,
      contentType: "application/json",
      body: JSON.stringify(body),
    });
  });
}

test.describe("Operations missed-arrival queue UI contract", () => {
  test("lists a reported missed arrival with its note and window", async ({ page }) => {
    await mockQueue(page, 200, { data: [entry()] });
    await page.goto("/staff/ops/no-shows");

    await expect(page.locator('[data-testid="queue-row"]')).toHaveCount(1);
    await expect(page.locator('[data-testid="queue-note"]')).toContainText("Waited 40 minutes");
    await expect(page.locator('[data-testid="queue-eligible"]')).toBeVisible();
  });

  test("tells a signed-in colleague without the permission, instead of bouncing them to login", async ({
    page,
  }) => {
    // 403 is not 401. Sending someone who is already signed in back to a login page would be a
    // dead end, and it would hide the real reason: this decision is deliberately restricted.
    await mockQueue(page, 403, { error: "FORBIDDEN", message: "Insufficient permissions." });
    await page.goto("/staff/ops/no-shows");

    await expect(page.locator('[data-testid="queue-forbidden"]')).toBeVisible();
    await expect(page.locator('[data-testid="queue-row"]')).toHaveCount(0);
    expect(new URL(page.url()).pathname).toBe("/staff/ops/no-shows");
  });

  test("will not offer a decision while the grace period is still running", async ({ page }) => {
    // The server refuses it anyway; the screen must not invite the attempt, and must say when
    // the wait ends rather than showing a dead button.
    await mockQueue(page, 200, {
      data: [
        entry({
          eligibleNow: false,
          eligibleAt: new Date(Date.now() + 1_800_000).toISOString(),
        }),
      ],
    });
    await page.goto("/staff/ops/no-shows");

    await expect(page.locator('[data-testid="queue-in-grace"]')).toBeVisible();
    await expect(page.locator('[data-testid="queue-mark-no-show"]')).toBeDisabled();
    // Dismissal stays available: clearing a mistaken report should never make a customer wait.
    await expect(page.locator('[data-testid="queue-dismiss"]')).toBeEnabled();
  });

  test("asks before confirming, and says the pass will be revoked", async ({ page }) => {
    await mockQueue(page, 200, { data: [entry()] });
    await page.goto("/staff/ops/no-shows");

    await page.locator('[data-testid="queue-mark-no-show"]').click();

    const confirm = page.locator('[data-testid="queue-confirm"]');
    await expect(confirm).toBeVisible();
    await expect(confirm).toContainText(/revokes the customer's discount pass/i);
    await expect(confirm).toContainText(/cannot be undone/i);
  });

  test("sends the decision with the row's version and reports the outcome", async ({ page }) => {
    await mockQueue(page, 200, { data: [entry()] });
    let sent: Record<string, unknown> | null = null;
    await page.route(`**/api/v1/staff/reservations/${RESERVATION}/no-show`, async (route) => {
      sent = route.request().postDataJSON();
      await route.fulfill({
        status: 200,
        contentType: "application/json",
        body: JSON.stringify({
          reservationId: RESERVATION,
          status: "NO_SHOW",
          version: 2,
          outcome: "CONFIRMED_NO_SHOW",
          resolvedAt: new Date().toISOString(),
        }),
      });
    });

    await page.goto("/staff/ops/no-shows");
    await page.locator('[data-testid="queue-mark-no-show"]').click();
    await page.locator('[data-testid="queue-confirm-yes"]').click();

    await expect(page.locator('[data-testid="queue-notice"]')).toContainText(/no-show/i);
    // Optimistic concurrency must travel from the row the operator actually looked at.
    expect(sent!.expectedVersion).toBe(1);
    expect(sent!.outcome).toBe("CONFIRMED_NO_SHOW");
  });

  test("dismisses without a confirmation step and says the booking is untouched", async ({
    page,
  }) => {
    await mockQueue(page, 200, { data: [entry()] });
    let sent: Record<string, unknown> | null = null;
    await page.route(`**/api/v1/staff/reservations/${RESERVATION}/no-show`, async (route) => {
      sent = route.request().postDataJSON();
      await route.fulfill({
        status: 200,
        contentType: "application/json",
        body: JSON.stringify({
          reservationId: RESERVATION,
          status: "CONFIRMED",
          version: 1,
          outcome: "DISMISSED",
          resolvedAt: new Date().toISOString(),
        }),
      });
    });

    await page.goto("/staff/ops/no-shows");
    await page.locator('[data-testid="queue-dismiss"]').click();

    await expect(page.locator('[data-testid="queue-notice"]')).toContainText(/pass still works/i);
    expect(sent!.outcome).toBe("DISMISSED");
  });

  test("offers only dismissal once the customer has arrived", async ({ page }) => {
    const arrived = entry();
    await mockQueue(page, 200, {
      data: [
        {
          ...arrived,
          reservation: { ...arrived.reservation, status: "CHECKED_IN", version: 2 },
          eligibleNow: false,
        },
      ],
    });

    await page.goto("/staff/ops/no-shows");

    await expect(page.locator('[data-testid="queue-not-awaiting"]')).toBeVisible();
    await expect(page.locator('[data-testid="queue-mark-no-show"]')).toBeDisabled();
    await expect(page.locator('[data-testid="queue-dismiss"]')).toBeEnabled();
  });

  test("surfaces a refused decision and refreshes rather than leaving a stale row", async ({
    page,
  }) => {
    // A 409 means the row the operator was looking at is out of date, so showing the error
    // without reloading would invite the same failed press again.
    await mockQueue(page, 200, { data: [entry()] });
    let queueCalls = 0;
    await page.route("**/api/v1/staff/arrival-failures", async (route) => {
      queueCalls += 1;
      await route.fulfill({
        status: 200,
        contentType: "application/json",
        body: JSON.stringify({ data: [entry()] }),
      });
    });
    await page.route(`**/api/v1/staff/reservations/${RESERVATION}/no-show`, async (route) => {
      await route.fulfill({
        status: 409,
        contentType: "application/json",
        body: JSON.stringify({
          error: "VERSION_CONFLICT",
          message: "This reservation changed; reload and try again.",
        }),
      });
    });

    await page.goto("/staff/ops/no-shows");
    const callsBefore = queueCalls;
    await page.locator('[data-testid="queue-dismiss"]').click();

    await expect(page.locator('[data-testid="queue-error"]')).toContainText(/reload/i);
    await expect.poll(() => queueCalls).toBeGreaterThan(callsBefore);
  });

  test("says plainly when nothing is waiting", async ({ page }) => {
    await mockQueue(page, 200, { data: [] });
    await page.goto("/staff/ops/no-shows");

    await expect(page.locator('[data-testid="queue-empty"]')).toBeVisible();
    await expect(page.locator('[data-testid="queue-row"]')).toHaveCount(0);
  });

  test("reports a failure to load without pretending the queue is empty", async ({ page }) => {
    // An empty-looking queue after a failed load would read as "nobody missed an appointment",
    // which is the most misleading thing this screen could say.
    await mockQueue(page, 500, { error: "INTERNAL_ERROR", message: "An unexpected error." });
    await page.goto("/staff/ops/no-shows");

    await expect(page.locator('[data-testid="queue-load-error"]')).toBeVisible();
    await expect(page.locator('[data-testid="queue-empty"]')).toHaveCount(0);
  });
});
