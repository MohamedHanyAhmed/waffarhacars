import { defineConfig, devices } from "@playwright/test";

const PORT = process.env.PORT || "3000";
const BASE_URL = process.env.BASE_URL || `http://localhost:${PORT}`;

export default defineConfig({
  testDir: "./src/test/e2e",
  fullyParallel: false,
  retries: 0,
  workers: 1,
  use: {
    baseURL: BASE_URL,
    trace: "retain-on-failure",
    screenshot: "only-on-failure",
  },
  projects: [
    {
      name: "Desktop Chrome",
      testMatch:
        /(showcase|customer-auth|staff-auth-ui-mocked|provider-terminal-ui-mocked|customer-reservations-ui-mocked|customer-booking-ui-mocked|ops-no-show-queue-ui-mocked|ops-disputes-ui-mocked|settlement-ui-mocked|review-ui-mocked|staff-provider-onboarding)\.spec\.ts/,
      use: { ...devices["Desktop Chrome"], viewport: { width: 1440, height: 900 } },
    },
    {
      name: "Mobile Chrome",
      testMatch:
        /(showcase|customer-auth|staff-auth-ui-mocked|provider-terminal-ui-mocked|customer-reservations-ui-mocked|customer-booking-ui-mocked|ops-no-show-queue-ui-mocked|ops-disputes-ui-mocked|settlement-ui-mocked|review-ui-mocked|staff-provider-onboarding)\.spec\.ts/,
      use: { ...devices["Pixel 5"], viewport: { width: 390, height: 844 } },
    },
    {
      name: "PostgreSQL Real Staff Provider Onboarding",
      testMatch: /staff-provider-onboarding-real\.spec\.ts/,
      use: { ...devices["Desktop Chrome"], viewport: { width: 1440, height: 900 } },
    },
    {
      name: "PostgreSQL Real Staff Offers",
      testMatch: /(staff-offers-real|offer-fitment-real)\.spec\.ts/,
      use: { ...devices["Desktop Chrome"], viewport: { width: 1440, height: 900 } },
    },
    {
      name: "PostgreSQL Real Staff Capabilities",
      testMatch: /(staff-capabilities-real|capability-settlement-real)\.spec\.ts/,
      use: { ...devices["Desktop Chrome"], viewport: { width: 1440, height: 900 } },
    },
    {
      name: "PostgreSQL Real Customer Discovery",
      testMatch: /customer-discovery-real\.spec\.ts/,
      use: { ...devices["Desktop Chrome"], viewport: { width: 1440, height: 900 } },
    },
    {
      name: "Visual Evidence Capture",
      testMatch: /screenshots\.spec\.ts/,
      use: { ...devices["Desktop Chrome"] },
    },
  ],
});
