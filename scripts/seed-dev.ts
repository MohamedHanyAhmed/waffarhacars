/**
 * Fills a local PostgreSQL database with a world the app can actually show.
 *
 *   npm run db:test:up          # or point DATABASE_URL at your own PostgreSQL
 *   npm run prisma:migrate:deploy
 *   npm run seed:dev
 *
 * Refuses to run against the production profile, and refuses a second time rather than
 * quietly creating a second workshop. Pass --force to seed another one anyway.
 */
// First, so .env is loaded before anything reads the environment. Real variables win.
import "dotenv/config";
import { seedDevWorld, alreadySeeded } from "../src/lib/dev-seed/world";
import { disconnectDb } from "../src/lib/db";

async function main() {
  const force = process.argv.includes("--force");

  if (!force && (await alreadySeeded())) {
    console.error(
      [
        "This database already has a seeded world.",
        "",
        "  Re-running would add a second workshop rather than replace the first.",
        "  To start clean:   npm run db:test:down && npm run db:test:up && npm run prisma:migrate:deploy",
        "  To add another:   npm run seed:dev -- --force",
      ].join("\n")
    );
    process.exitCode = 1;
    return;
  }

  const world = await seedDevWorld();
  const price = (Number(world.customerPriceMinor) / 100).toFixed(2);
  const normal = (Number(world.normalPriceMinor) / 100).toFixed(2);

  console.log(
    [
      "Seeded a published offer you can find, book and complete.",
      "",
      `  Workshop    Orbit Auto Care, Heliopolis branch (open 09:00-18:00 daily)`,
      `  Offer       Full synthetic oil change, EGP ${price} (normally EGP ${normal})`,
      `  Fits        ${world.makeName} ${world.modelName}, ${world.coveredYears.from}-${world.coveredYears.to}`,
      "",
      `  offerId     ${world.offerId}`,
      `  branchId    ${world.branchId}`,
      `  providerId  ${world.providerId}`,
      "",
      "Next:",
      "  - npm run dev, then browse the offers page to see it listed.",
      `  - Sign up as a customer and add a ${world.makeName} ${world.modelName} (${world.coveredYears.from}-${world.coveredYears.to})`,
      "    to book it. A car outside those years is refused on purpose: that is the",
      "    verified-fitment rule working, not a bug.",
      "  - npm run staff:provision creates a staff account you can sign in with. The",
      "    accounts this seed created author the records and cannot log in.",
    ].join("\n")
  );
}

main()
  .catch((error) => {
    console.error(error instanceof Error ? error.message : error);
    process.exitCode = 1;
  })
  .finally(() => disconnectDb());
