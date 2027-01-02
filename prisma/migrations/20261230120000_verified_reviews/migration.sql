-- CreateTable
CREATE TABLE "verified_reviews" (
    "id" UUID NOT NULL,
    "reservationId" UUID NOT NULL,
    "customerUserId" UUID NOT NULL,
    "providerOrganizationId" UUID NOT NULL,
    "branchId" UUID NOT NULL,
    "offerId" UUID NOT NULL,
    "rating" INTEGER NOT NULL,
    "priceHonored" BOOLEAN NOT NULL,
    "scopeHonored" BOOLEAN NOT NULL,
    "comment" VARCHAR(2000),
    "submittedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "hiddenAt" TIMESTAMP(3),
    "hiddenByUserId" UUID,
    "hiddenReason" VARCHAR(500),

    CONSTRAINT "verified_reviews_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "verified_reviews_reservationId_key" ON "verified_reviews"("reservationId");

-- CreateIndex
CREATE INDEX "verified_reviews_branchId_hiddenAt_idx" ON "verified_reviews"("branchId", "hiddenAt");

-- CreateIndex
CREATE INDEX "verified_reviews_providerOrganizationId_submittedAt_idx" ON "verified_reviews"("providerOrganizationId", "submittedAt");

-- AddForeignKey
ALTER TABLE "verified_reviews" ADD CONSTRAINT "verified_reviews_reservationId_fkey" FOREIGN KEY ("reservationId") REFERENCES "reservations"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "verified_reviews" ADD CONSTRAINT "verified_reviews_customerUserId_fkey" FOREIGN KEY ("customerUserId") REFERENCES "user"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "verified_reviews" ADD CONSTRAINT "verified_reviews_providerOrganizationId_fkey" FOREIGN KEY ("providerOrganizationId") REFERENCES "provider_organizations"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "verified_reviews" ADD CONSTRAINT "verified_reviews_branchId_fkey" FOREIGN KEY ("branchId") REFERENCES "provider_branches"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "verified_reviews" ADD CONSTRAINT "verified_reviews_offerId_fkey" FOREIGN KEY ("offerId") REFERENCES "offers"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "verified_reviews" ADD CONSTRAINT "verified_reviews_hiddenByUserId_fkey" FOREIGN KEY ("hiddenByUserId") REFERENCES "user"("id") ON DELETE RESTRICT ON UPDATE CASCADE;


-- A rating outside the scale is not a rating. Checked by the database so no route, script or
-- future caller can write one.
ALTER TABLE "verified_reviews"
  ADD CONSTRAINT "verified_reviews_rating_check" CHECK ("rating" BETWEEN 1 AND 5);

-- Hiding a review is a moderation action, so it carries who did it and why. All three fields
-- move together: a hidden review with no recorded reason is a decision nobody can review later,
-- and an author or reason without a hiddenAt is a record of something that never happened.
ALTER TABLE "verified_reviews"
  ADD CONSTRAINT "verified_reviews_hidden_check" CHECK (
    ("hiddenAt" IS NULL AND "hiddenByUserId" IS NULL AND "hiddenReason" IS NULL)
    OR ("hiddenAt" IS NOT NULL AND "hiddenByUserId" IS NOT NULL AND "hiddenReason" IS NOT NULL)
  );

-- An empty comment is not a comment; it should be absent rather than blank, so a screen can
-- tell "said nothing" from "said something empty".
ALTER TABLE "verified_reviews"
  ADD CONSTRAINT "verified_reviews_comment_check" CHECK (
    "comment" IS NULL OR length(btrim("comment")) > 0
  );
