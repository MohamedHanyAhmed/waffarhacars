-- Provider staff identity and workshop check-in (PR 5A).
--
-- Adds the workshop side of the platform: an identity may belong to one provider
-- organization and be assigned to specific branches of it, and an arrival at a branch is
-- recorded once per reservation.
--
-- The cross-provider invariant is structural, not checked in code. Both foreign keys on
-- provider_branch_assignments are composite and share "providerOrganizationId", so the
-- database refuses an assignment whose branch belongs to a different workshop than the
-- membership. docs/13 section 8 names these tables organization_memberships and
-- branch_assignments, and section 7 names them provider_staff_assignments; the names used
-- here say whose staff they are and follow the repo's provider_ prefix.

-- CreateEnum
CREATE TYPE "ProviderStaffRole" AS ENUM ('BRANCH_ATTENDANT', 'BRANCH_MANAGER');
-- CreateEnum
CREATE TYPE "ProviderStaffStatus" AS ENUM ('ACTIVE', 'SUSPENDED');
-- CreateEnum
CREATE TYPE "CheckInMethod" AS ENUM ('SCANNED_TOKEN', 'FALLBACK_CODE');
-- CreateTable
CREATE TABLE "provider_staff_memberships" (
    "id" UUID NOT NULL DEFAULT pg_catalog.gen_random_uuid(),
    "userId" UUID NOT NULL,
    "providerOrganizationId" UUID NOT NULL,
    "role" "ProviderStaffRole" NOT NULL,
    "status" "ProviderStaffStatus" NOT NULL DEFAULT 'ACTIVE',
    "version" INTEGER NOT NULL DEFAULT 1,
    "createdByUserId" UUID NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,
    CONSTRAINT "provider_staff_memberships_pkey" PRIMARY KEY ("id")
);
-- CreateTable
CREATE TABLE "provider_branch_assignments" (
    "id" UUID NOT NULL DEFAULT pg_catalog.gen_random_uuid(),
    "membershipId" UUID NOT NULL,
    "providerOrganizationId" UUID NOT NULL,
    "branchId" UUID NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT "provider_branch_assignments_pkey" PRIMARY KEY ("id")
);
-- CreateTable
CREATE TABLE "check_in_events" (
    "id" UUID NOT NULL DEFAULT pg_catalog.gen_random_uuid(),
    "reservationId" UUID NOT NULL,
    "passId" UUID NOT NULL,
    "branchId" UUID NOT NULL,
    "staffUserId" UUID NOT NULL,
    "method" "CheckInMethod" NOT NULL,
    "occurredAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT "check_in_events_pkey" PRIMARY KEY ("id")
);
-- CreateIndex
CREATE UNIQUE INDEX "provider_staff_memberships_userId_key" ON "provider_staff_memberships"("userId");
-- CreateIndex
CREATE INDEX "provider_staff_memberships_providerOrganizationId_status_idx" ON "provider_staff_memberships"("providerOrganizationId", "status");
-- CreateIndex
CREATE UNIQUE INDEX "provider_staff_memberships_id_providerOrganizationId_key" ON "provider_staff_memberships"("id", "providerOrganizationId");
-- CreateIndex
CREATE INDEX "provider_branch_assignments_branchId_idx" ON "provider_branch_assignments"("branchId");
-- CreateIndex
CREATE UNIQUE INDEX "provider_branch_assignments_membershipId_branchId_key" ON "provider_branch_assignments"("membershipId", "branchId");
-- CreateIndex
CREATE UNIQUE INDEX "check_in_events_reservationId_key" ON "check_in_events"("reservationId");
-- CreateIndex
CREATE UNIQUE INDEX "check_in_events_passId_key" ON "check_in_events"("passId");
-- CreateIndex
CREATE INDEX "check_in_events_branchId_occurredAt_idx" ON "check_in_events"("branchId", "occurredAt");
-- AddForeignKey
ALTER TABLE "provider_staff_memberships" ADD CONSTRAINT "provider_staff_memberships_userId_fkey" FOREIGN KEY ("userId") REFERENCES "user"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
-- AddForeignKey
ALTER TABLE "provider_staff_memberships" ADD CONSTRAINT "provider_staff_memberships_providerOrganizationId_fkey" FOREIGN KEY ("providerOrganizationId") REFERENCES "provider_organizations"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
-- AddForeignKey
ALTER TABLE "provider_staff_memberships" ADD CONSTRAINT "provider_staff_memberships_createdByUserId_fkey" FOREIGN KEY ("createdByUserId") REFERENCES "user"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
-- AddForeignKey
ALTER TABLE "provider_branch_assignments" ADD CONSTRAINT "provider_branch_assignments_membershipId_providerOrganizat_fkey" FOREIGN KEY ("membershipId", "providerOrganizationId") REFERENCES "provider_staff_memberships"("id", "providerOrganizationId") ON DELETE RESTRICT ON UPDATE CASCADE;
-- AddForeignKey
ALTER TABLE "provider_branch_assignments" ADD CONSTRAINT "provider_branch_assignments_branchId_providerOrganizationI_fkey" FOREIGN KEY ("branchId", "providerOrganizationId") REFERENCES "provider_branches"("id", "providerOrganizationId") ON DELETE RESTRICT ON UPDATE CASCADE;
-- AddForeignKey
ALTER TABLE "check_in_events" ADD CONSTRAINT "check_in_events_reservationId_fkey" FOREIGN KEY ("reservationId") REFERENCES "reservations"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
-- AddForeignKey
ALTER TABLE "check_in_events" ADD CONSTRAINT "check_in_events_passId_fkey" FOREIGN KEY ("passId") REFERENCES "discount_check_in_passes"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
-- AddForeignKey
ALTER TABLE "check_in_events" ADD CONSTRAINT "check_in_events_branchId_fkey" FOREIGN KEY ("branchId") REFERENCES "provider_branches"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
-- AddForeignKey
ALTER TABLE "check_in_events" ADD CONSTRAINT "check_in_events_staffUserId_fkey" FOREIGN KEY ("staffUserId") REFERENCES "user"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
