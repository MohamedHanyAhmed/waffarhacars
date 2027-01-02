import { expect, test, type Page } from "@playwright/test";

/**
 * The cars and booking screens with the API intercepted, for outcomes that are hard to cause on
 * demand: lost answers, full times and refusals. The same journey against real PostgreSQL is in
 * customer-discovery-real.spec.ts.
 */

const OFFER = "11111111-1111-4111-8111-111111111111";
const CAR = "22222222-2222-4222-8222-222222222222";
const BOOKING = "33333333-3333-4333-8333-333333333333";
const MAKE = "44444444-4444-4444-8444-444444444444";
const MODEL = "55555555-5555-4555-8555-555555555555";
const OTHER = "66666666-6666-4666-8666-666666666666";
const BOOK_URL = `/customer/offers/${OFFER}/book`;

const car = {
  id: CAR,
  makeId: MAKE,
  modelId: MODEL,
  modelYear: 2021,
  version: 1,
  archivedAt: null,
  make: { code: "MAKE", nameEn: "Nissan", nameAr: "نيسان", isActive: true },
  model: { code: "MODEL", nameEn: "Sunny", nameAr: "صني", isActive: true },
  catalogAvailable: true,
};

function offer(overrides: Record<string, unknown> = {}) {
  return {
    offerId: OFFER,
    revisionId: OTHER,
    provider: { id: OTHER, nameEn: "Test center", nameAr: "مركز تجريبي" },
    branch: {
      id: OTHER,
      nameEn: "Test branch",
      nameAr: "فرع تجريبي",
      cluster: "NASR_CITY_HELIOPOLIS",
      streetAddressEn: "12 Baghdad Street",
      streetAddressAr: "١٢ شارع بغداد",
      landmarkEn: null,
      landmarkAr: null,
      latitude: "30.1",
      longitude: "31.3",
      operatingHours: Array.from({ length: 7 }, (_, dayOfWeek) => ({
        dayOfWeek,
        openTime: "00:00",
        closeTime: "23:59",
        isClosed: false,
      })),
    },
    category: { code: "CAR_WASH", nameEn: "Car washing", nameAr: "غسيل السيارات" },
    service: {
      code: "WASH",
      nameEn: "Full wash",
      nameAr: "غسيل كامل",
      scopeEn: "Scope",
      scopeAr: "نطاق",
    },
    titleEn: "Full wash offer",
    titleAr: "عرض غسيل كامل",
    includedLaborEn: "Labor",
    includedLaborAr: "عمل",
    includedPartsEn: "Parts",
    includedPartsAr: "قطع",
    excludedLaborEn: "None",
    excludedLaborAr: "لا شيء",
    excludedPartsEn: "None",
    excludedPartsAr: "لا شيء",
    bookingRule: "APPOINTMENT_REQUIRED",
    durationMinutes: 45,
    validFrom: new Date(Date.now() - 86_400_000).toISOString(),
    validUntil: new Date(Date.now() + 20 * 86_400_000).toISOString(),
    normalPriceMinor: "100000",
    customerPriceMinor: "80000",
    savingsMinor: "20000",
    discountRateBps: "2000",
    ...overrides,
  };
}

async function json(page: Page, url: string, body: unknown, status = 200) {
  await page.route(url, (route) =>
    route.fulfill({ status, contentType: "application/json", body: JSON.stringify(body) })
  );
}

async function mockBooking(page: Page, cars: unknown[] = [car], match = "MATCH") {
  await json(page, `**/api/v1/offers/${OFFER}`, offer());
  await json(page, "**/api/v1/garage?*", { items: cars, nextCursor: null });
  await json(page, `**/api/v1/garage/${CAR}/offer-matches/${OFFER}`, {
    offerId: OFFER,
    vehicleId: CAR,
    status: match,
  });
}

async function mockCatalog(page: Page) {
  await page.route("**/api/v1/vehicles/catalog?*", (route) => {
    const models = new URL(route.request().url()).searchParams.has("makeId");
    return route.fulfill({
      contentType: "application/json",
      body: JSON.stringify({
        items: models
          ? [{ id: MODEL, makeId: MAKE, code: "MODEL", nameEn: "Sunny", nameAr: "صني" }]
          : [{ id: MAKE, code: "MAKE", nameEn: "Nissan", nameAr: "نيسان" }],
        nextCursor: null,
      }),
    });
  });
}

async function chooseTime(page: Page) {
  await page.getByTestId("booking-day").selectOption({ index: 2 });
  await page.getByTestId("booking-time").selectOption({ index: 1 });
}

async function fillCar(page: Page) {
  await page.getByTestId("car-make").selectOption(MAKE);
  await page.getByTestId("car-model").selectOption(MODEL);
  await page.getByTestId("car-year").selectOption("2021");
}

test.describe("Customer cars and booking UI contract", () => {
  test("sends a signed-out customer to sign in and back to the same booking", async ({ page }) => {
    await json(page, `**/api/v1/offers/${OFFER}`, offer());
    await json(page, "**/api/v1/garage?*", { error: "UNAUTHENTICATED" }, 401);
    await page.goto(BOOK_URL);
    await expect(page.getByTestId("account-signedOut").getByRole("link")).toHaveAttribute(
      "href",
      `/auth/login?returnUrl=${encodeURIComponent(BOOK_URL)}`
    );
  });

  test("books a time and, after a lost answer, retries with the same command", async ({ page }) => {
    await mockBooking(page);
    const sent: Array<Record<string, string>> = [];
    await page.route("**/api/v1/reservations", (route) => {
      sent.push(route.request().postDataJSON());
      // The first answer never arrives, though the server may have acted on it.
      if (sent.length === 1) return route.abort();
      return route.fulfill({
        status: 201,
        contentType: "application/json",
        body: JSON.stringify({
          command: { commandId: sent[1].commandId, outcome: "APPLIED", httpStatus: 201 },
          reservationId: BOOKING,
          pass: null,
        }),
      });
    });
    await page.goto(BOOK_URL);
    await expect(page.getByTestId("booking-fit")).toHaveAttribute("data-status", "MATCH");
    await expect(page.getByTestId("booking-submit")).toBeDisabled();
    await chooseTime(page);
    await page.getByTestId("booking-submit").click();
    await expect(page.getByTestId("booking-problem")).toContainText(/will not book twice/i);
    await page.getByTestId("booking-submit").click();
    await expect(page.getByTestId("booking-confirmed")).toContainText("12 Baghdad Street");
    expect(sent).toHaveLength(2);
    expect(sent[1]).toEqual(sent[0]);
    expect(sent[0]).toMatchObject({ offerId: OFFER, customerVehicleId: CAR });
  });

  test("explains a full time and uses a new command for the next one", async ({ page }) => {
    await mockBooking(page);
    const ids: string[] = [];
    await page.route("**/api/v1/reservations", (route) => {
      ids.push(route.request().postDataJSON().commandId);
      return route.fulfill({
        status: 409,
        contentType: "application/json",
        body: JSON.stringify({ error: "CAPACITY_EXHAUSTED", message: "Rejected." }),
      });
    });
    await page.goto(BOOK_URL);
    await chooseTime(page);
    await page.getByTestId("booking-submit").click();
    await expect(page.getByTestId("booking-problem")).toContainText(/that time is full/i);
    await page.getByTestId("booking-submit").click();
    await expect.poll(() => ids.length).toBe(2);
    expect(ids[1]).not.toBe(ids[0]);
  });

  test("does not let an uncovered car be booked", async ({ page }) => {
    await mockBooking(page, [car], "NO_MATCH");
    await page.goto(BOOK_URL);
    await expect(page.getByTestId("booking-fit")).toContainText(/does not cover this car/i);
    await chooseTime(page);
    await expect(page.getByTestId("booking-submit")).toBeDisabled();
  });

  test("offers no booking form for a center that takes phone bookings only", async ({ page }) => {
    await mockBooking(page);
    await json(page, `**/api/v1/offers/${OFFER}`, offer({ bookingRule: "CONTACT_TO_BOOK" }));
    await page.goto(BOOK_URL);
    await expect(page.locator("main")).toContainText(/by phone only/i);
    await expect(page.getByTestId("booking-form")).toHaveCount(0);
  });

  test("lets a new customer add a car without leaving the booking", async ({ page }) => {
    await mockBooking(page);
    await mockCatalog(page);
    const cars: unknown[] = [];
    await page.route("**/api/v1/garage?*", (route) =>
      route.fulfill({
        contentType: "application/json",
        body: JSON.stringify({ items: cars, nextCursor: null }),
      })
    );
    await page.route("**/api/v1/garage", (route) => {
      expect(route.request().postDataJSON()).toMatchObject({
        makeId: MAKE,
        modelId: MODEL,
        modelYear: 2021,
      });
      cars.push(car);
      return route.fulfill({
        status: 201,
        contentType: "application/json",
        body: JSON.stringify({ receipt: { resourceId: CAR, outcome: "APPLIED" }, replayed: false }),
      });
    });
    await page.goto(BOOK_URL);
    await fillCar(page);
    await page.getByTestId("car-save").click();
    await expect(page.getByTestId("booking-car")).toHaveValue(CAR);
    await expect(page.getByTestId("booking-fit")).toHaveAttribute("data-status", "MATCH");
  });

  test("hides removed cars, and asks before removing one", async ({ page }) => {
    await mockCatalog(page);
    let removed = false;
    await page.route("**/api/v1/garage?*", (route) =>
      route.fulfill({
        contentType: "application/json",
        body: JSON.stringify({
          items: [
            { ...car, archivedAt: removed ? new Date().toISOString() : null },
            { ...car, id: OTHER, archivedAt: new Date().toISOString() },
          ],
          nextCursor: null,
        }),
      })
    );
    await page.route(`**/api/v1/garage/${CAR}`, (route) => {
      expect(route.request().method()).toBe("DELETE");
      expect(route.request().postDataJSON()).toMatchObject({ expectedVersion: 1 });
      removed = true;
      return route.fulfill({
        contentType: "application/json",
        body: JSON.stringify({ receipt: { resourceId: CAR, outcome: "APPLIED" }, replayed: false }),
      });
    });
    await page.goto("/customer/cars");
    await expect(page.getByTestId("car-card")).toHaveCount(1);
    await page.getByTestId("car-remove").click();
    expect(removed).toBe(false);
    await page.getByTestId("car-remove-confirm").click();
    await expect(page.getByTestId("cars-empty")).toBeVisible();
  });

  test("shows the booking in Arabic, right to left, without overflowing", async ({ page }) => {
    await mockBooking(page);
    await page.goto(BOOK_URL);
    await page.getByTestId("discovery-locale").click();
    await expect(page.locator("html")).toHaveAttribute("dir", "rtl");
    await expect(page.getByTestId("booking-form")).toContainText("وقت الوصول");
    await expect(page.locator("main")).toContainText("عرض غسيل كامل");
    await expect(page.locator("body")).not.toContainText("customerAccount.");
    expect(
      await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)
    ).toBe(true);
    await page.screenshot({
      path: test.info().outputPath("customer-booking-arabic.png"),
      fullPage: true,
    });
  });
});
