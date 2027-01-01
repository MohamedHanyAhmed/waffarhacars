/**
 * The dev seed is the first command a new contributor runs, and a seed that silently stops
 * producing a discoverable offer is worse than none: it greets them with an app that looks
 * broken and sends them hunting through twelve PRs of business rules to find out why.
 *
 * So the seed is exercised here, against the same real PostgreSQL as everything else. It builds
 * its world through the real maker-checker routes, which means this also guards the seed against
 * the rules changing underneath it -- if publication grows a step, this fails instead of the
 * seed quietly producing an invisible offer.
 */
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { getPrisma } from "@/lib/db";
import { GET as offerDetailRoute } from "@/app/api/v1/offers/[offerId]/route";
import { alreadySeeded, seedDevWorld } from "@/lib/dev-seed/world";
import {
  request,
  setupIntegrationWorld,
  teardownIntegrationWorld,
} from "./helpers/reservation-world";

beforeAll(setupIntegrationWorld, 240_000);
afterAll(teardownIntegrationWorld, 120_000);

describe("The dev seed", () => {
  // Seeded once. These suites share a database, so seeding per test would both triple a slow
  // setup and make "has this been seeded already?" depend on which test ran first.
  let world: Awaited<ReturnType<typeof seedDevWorld>>;

  beforeAll(async () => {
    expect(await alreadySeeded()).toBe(false);
    world = await seedDevWorld();
  }, 120_000);

  it("produces an offer a customer can actually find", async () => {
    // Detail first: this is what the seed promises, and what the reviews panel reads.
    const detail = await offerDetailRoute(request(`/api/v1/offers/${world.offerId}`, "GET"), {
      params: Promise.resolve({ offerId: world.offerId }),
    });
    expect(detail.status).toBe(200);
    // Both public discovery routes return their payload unwrapped: the offer itself here, and
    // { items, nextCursor } from the list. There is no { offer } envelope.
    const offer = await detail.json();
    expect(offer.titleEn).toBe("Full synthetic oil change");
    expect(offer.customerPriceMinor).toBe(world.customerPriceMinor);

    // Publication asserted directly rather than by looking for the offer in the public list.
    // The list is paginated and these suites share a database, so which page the offer lands on
    // depends on what other tests created -- it failed here for exactly that reason, with the
    // offer present and served.
    //
    // Nothing is lost. The detail route above runs the same eligibleRowsQuery as the list, so
    // its 200 already requires the publication to be PUBLISHED, the revision APPROVED, provider
    // and branch ACTIVE and vetted, every attestation set, and the branch capability to cover
    // the offer's fitment. This names the one step that is easiest to leave out and hardest to
    // notice, since an approved-but-unpublished offer is invisible with no error anywhere.
    const publication = await getPrisma().offerPublication.findUniqueOrThrow({
      where: { offerId: world.offerId },
      select: { status: true, pinnedRevisionId: true },
    });
    expect(publication.status).toBe("PUBLISHED");
    expect(publication.pinnedRevisionId).toBe(world.revisionId);
  });

  it("is detectable afterwards, so a second run refuses instead of duplicating", async () => {
    // The script stops on this signal. If it stopped working, re-seeding would pile up
    // workshops and fill the offer list with identical rows.
    expect(await alreadySeeded()).toBe(true);
  });

  it("covers the years the summary it prints claims it covers", async () => {
    // The printed line tells a newcomer which car to add, and a car outside the range is
    // refused by design. If these drift apart, the first thing they try looks like a bug.
    const coverage = await getPrisma().offerFitmentCoverage.findMany({
      where: { revisionId: world.revisionId },
      select: { makeId: true, modelId: true, yearFrom: true, yearTo: true },
    });
    expect(coverage).toHaveLength(1);
    expect(coverage[0]).toMatchObject({
      makeId: world.makeId,
      modelId: world.modelId,
      yearFrom: world.coveredYears.from,
      yearTo: world.coveredYears.to,
    });
  });
});
