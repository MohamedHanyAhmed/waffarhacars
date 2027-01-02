import { test, expect, type Page } from "@playwright/test";

/**
 * The customer's review of a completed visit, and what a shopper is shown on the offer.
 *
 * The API is intercepted so the screens' own behaviour is what is under test; the endpoints
 * themselves are covered against real PostgreSQL in src/test/integration/review.test.ts.
 */

const RESERVATION = "33333333-3333-4333-8333-333333333333";

function reservation(overrides: Record<string, unknown> = {}) {
  return {
    id: RESERVATION,
    status: "COMPLETED",
    version: 3,
    scheduledStartAt: new Date(Date.now() - 86_400_000).toISOString(),
    scheduledEndAt: new Date(Date.now() - 82_800_000).toISOString(),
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

function reviewState(overrides: Record<string, unknown> = {}) {
  return {
    canReview: true,
    refusedBecause: null,
    secondsLeft: 28 * 86_400,
    review: null,
    ...overrides,
  };
}

async function mockReservations(page: Page, overrides: Record<string, unknown> = {}) {
  await page.route("**/api/v1/reservations", async (route) => {
    await route.fulfill({
      status: 200,
      contentType: "application/json",
      body: JSON.stringify({ data: [reservation(overrides)] }),
    });
  });
}

async function mockReview(page: Page, state: unknown, post?: { status: number; body: unknown }) {
  await page.route(`**/api/v1/reservations/${RESERVATION}/review`, async (route) => {
    if (route.request().method() === "POST") {
      if (!post) return route.fallback();
      await route.fulfill({
        status: post.status,
        contentType: "application/json",
        body: JSON.stringify(post.body),
      });
      return;
    }
    await route.fulfill({
      status: 200,
      contentType: "application/json",
      body: JSON.stringify(state),
    });
  });
}

test.describe("Customer review UI contract", () => {
  test("offers the form on a completed visit, with the two promises to confirm", async ({
    page,
  }) => {
    await mockReservations(page);
    await mockReview(page, reviewState());
    await page.goto("/reservations");

    const form = page.locator('[data-testid="review-form"]');
    await expect(form).toBeVisible();
    // The two tick-boxes are the point of the feature, not the stars.
    await expect(form.locator('[data-testid="review-price-honored"]')).toBeVisible();
    await expect(form.locator('[data-testid="review-scope-honored"]')).toBeVisible();
    await expect(form.locator('[data-testid="review-days-left"]')).toContainText("28");
    // A customer is told plainly that the comment is not published.
    await expect(form).toContainText(/only with the workshop/i);
  });

  test("shows no form on a visit that has not finished", async ({ page }) => {
    await mockReservations(page, { status: "CHECKED_IN", version: 2 });
    await mockReview(
      page,
      reviewState({
        canReview: false,
        refusedBecause: "RESERVATION_NOT_REVIEWABLE",
        secondsLeft: 0,
      })
    );
    await page.goto("/reservations");

    await expect(page.locator('[data-testid="reservation-card"]')).toHaveCount(1);
    await expect(page.locator('[data-testid="review-form"]')).toHaveCount(0);
  });

  test("explains a closed window instead of offering a form that would be refused", async ({
    page,
  }) => {
    await mockReservations(page);
    await mockReview(
      page,
      reviewState({ canReview: false, refusedBecause: "REVIEW_WINDOW_CLOSED", secondsLeft: 0 })
    );
    await page.goto("/reservations");

    await expect(page.locator('[data-testid="review-form"]')).toHaveCount(0);
    await expect(page.locator('[data-testid="review-unavailable"]')).toContainText(/closed/i);
  });

  test("tells someone who works at the center why they cannot review it", async ({ page }) => {
    await mockReservations(page);
    await mockReview(page, reviewState({ canReview: false, refusedBecause: "WORKS_AT_PROVIDER" }));
    await page.goto("/reservations");

    await expect(page.locator('[data-testid="review-form"]')).toHaveCount(0);
    await expect(page.locator('[data-testid="review-unavailable"]')).toContainText(/work at/i);
  });

  test("reads back a submitted review, including its two confirmations", async ({ page }) => {
    await mockReservations(page);
    await mockReview(
      page,
      reviewState({
        canReview: false,
        refusedBecause: "ALREADY_REVIEWED",
        review: {
          verifiedReviewId: "aaaaaaaa-1111-4111-8111-111111111111",
          rating: 4,
          priceHonored: true,
          scopeHonored: false,
          comment: "Quick, and they called before adding anything.",
          submittedAt: new Date().toISOString(),
          isHidden: false,
        },
      })
    );
    await page.goto("/reservations");

    const submitted = page.locator('[data-testid="review-submitted"]');
    await expect(submitted).toBeVisible();
    await expect(submitted.locator('[data-testid="review-comment"]')).toContainText(
      "called before"
    );
    await expect(submitted).toContainText(/Locked price honored/i);
    // Not delivered, so it must not be claimed.
    await expect(submitted).not.toContainText(/Full scope delivered/i);
    await expect(page.locator('[data-testid="review-form"]')).toHaveCount(0);
  });

  test("tells the author when their review has been hidden", async ({ page }) => {
    await mockReservations(page);
    await mockReview(
      page,
      reviewState({
        canReview: false,
        refusedBecause: "ALREADY_REVIEWED",
        review: {
          verifiedReviewId: "aaaaaaaa-1111-4111-8111-111111111111",
          rating: 1,
          priceHonored: false,
          scopeHonored: false,
          comment: "Unprintable.",
          submittedAt: new Date().toISOString(),
          isHidden: true,
        },
      })
    );
    await page.goto("/reservations");

    // Hidden from shoppers, never hidden from the person who wrote it.
    await expect(page.locator('[data-testid="review-comment"]')).toContainText("Unprintable");
    await expect(page.locator('[data-testid="review-hidden-notice"]')).toBeVisible();
  });

  test("keeps the refusal and what was typed when a submission is refused", async ({ page }) => {
    await mockReservations(page);
    await mockReview(page, reviewState(), {
      status: 409,
      body: {
        error: "REVIEW_WINDOW_CLOSED",
        message: "The window for reviewing this visit has closed.",
      },
    });
    await page.goto("/reservations");

    await page.locator('[data-testid="review-comment-input"]').fill("Worth saying.");
    await page.locator('[data-testid="review-submit"]').click();

    // The reload after a refusal must not wipe the reason, which is the PR 5D race again.
    const error = page.locator('[data-testid="review-error"]');
    await expect(error).toBeVisible();
    await expect(error).toContainText(/closed/i);
    await expect(page.locator('[data-testid="review-comment-input"]')).toHaveValue("Worth saying.");
  });

  test("records a review and replaces the form with what was said", async ({ page }) => {
    let submitted = false;
    await mockReservations(page);
    await page.route(`**/api/v1/reservations/${RESERVATION}/review`, async (route) => {
      if (route.request().method() === "POST") {
        submitted = true;
        await route.fulfill({
          status: 201,
          contentType: "application/json",
          body: JSON.stringify({
            outcome: "RECORDED",
            verifiedReviewId: "aaaaaaaa-1111-4111-8111-111111111111",
            submittedAt: new Date().toISOString(),
          }),
        });
        return;
      }
      await route.fulfill({
        status: 200,
        contentType: "application/json",
        body: JSON.stringify(
          submitted
            ? reviewState({
                canReview: false,
                refusedBecause: "ALREADY_REVIEWED",
                review: {
                  verifiedReviewId: "aaaaaaaa-1111-4111-8111-111111111111",
                  rating: 3,
                  priceHonored: true,
                  scopeHonored: true,
                  comment: null,
                  submittedAt: new Date().toISOString(),
                  isHidden: false,
                },
              })
            : reviewState()
        ),
      });
    });
    await page.goto("/reservations");

    await page.locator('[data-testid="review-star-3"]').click();
    await page.locator('[data-testid="review-submit"]').click();

    await expect(page.locator('[data-testid="review-submitted"]')).toBeVisible();
    await expect(page.locator('[data-testid="review-form"]')).toHaveCount(0);
  });
});
