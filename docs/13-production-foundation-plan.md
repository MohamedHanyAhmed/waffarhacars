# WaffarhaCars Production Foundation & Backend Architecture Plan

**Document ID:** `docs/13-production-foundation-plan.md`
**Status:** Submitted for Architecture Review & Explicit PM Approval
**Author:** Senior Implementation Engineer
**Target Runtime:** Node.js 24 LTS
**Review Date:** September 14, 2026

---

## 1. Architectural Decision Record: Data Access & ORM (Prisma 7)

### Context & Assessment

The production backend requires type-safe query execution, checked-in SQL migrations, compile-time schema validation, and predictable connection pooling across Next.js Server Components and Route Handlers.

- **Prisma 7 Selection:** Prisma 7 is a deliberate, fully supported GA choice for this release. It provides first-class TypeScript configuration (`prisma.config.ts`), strict ESM alignment, and mature `@prisma/adapter-pg` driver adapter integration with PostgreSQL 17.
- **Prisma 8 Status:** Prisma 8 is no longer a release candidate; however, Prisma 7 is chosen as the standardized, vetted foundation for this release to ensure operational stability, library compatibility, and predictable enterprise connection pooling.
- **Model-Free Baseline (PR 1):** In PR 1, the schema is model-free to establish the database connection pool, health infrastructure, and migration toolchain without manufacturing synthetic tables (e.g. fake metadata or healthcheck tables). The first genuine domain migration is deferred until PR 2 when actual domain entities are introduced.
- **No Automatic Rollback Safety:** Prisma Migrate does not provide automatic general-purpose schema rollbacks. All operational recoveries rely on forward-fixing with compensating migrations, strict expand/contract practices, or database Point-In-Time Recovery (PITR).
- **Decision:** Standardize on **Prisma ORM 7.10.0** with `@prisma/adapter-pg` and `pg.Pool`, pinned intentionally in `package.json`.

### Prisma 7 Implementation Requirements

1. **Native ESM:** The backend application and Prisma toolchain operate strictly in ECMAScript Modules mode (`"type": "module"`).
2. **`prisma.config.ts` Configuration:** Adopt Prisma 7's TypeScript configuration standard (`prisma.config.ts`), using `process.env.DATABASE_DIRECT_URL` for migration operations.
3. **Explicit Environment Loading:** Database URLs (`DATABASE_URL`, `DATABASE_DIRECT_URL`) must be explicitly loaded and validated via Zod schemas (`src/lib/env.ts`) with no silent defaults and generic secret-free error messages.
4. **Current Client Generator & Explicit Output Path:** Configure `generator client` with an explicit output destination (`output = "../src/generated/prisma"`), ignored in version control and generated during setup/build.
5. **Checked-In SQL Migrations & Immutability:** Schema changes are authored with `prisma migrate dev` producing immutable SQL migration files. In CI and production, migrations are executed strictly via `prisma migrate deploy`. Migrations are never executed implicitly during web application startup. `prisma db push` is strictly prohibited in deployment environments.
6. **Zero Preview Features:** The production schema uses only GA (General Availability) Prisma features. All `previewFeatures` flags are disallowed.

---

## 2. Server-Controlled Architecture & Demo Boundary

### Security Mandate: Server-Only Backend Selection

Client-side environment variables (such as `NEXT_PUBLIC_*`) are transmitted to the browser and are untrusted. Under no circumstances may a client dictate or select its authoritative database backend.

1. **Configuration Keys:** Environment profile and backend selection are governed strictly by server-only environment variables:
   ```bash
   APP_RUNTIME_PROFILE=showcase|production
   APP_DATA_BACKEND=demo|postgres
   ```
2. **Fail-Closed Production Invariant:**
   - Both `APP_RUNTIME_PROFILE` and `APP_DATA_BACKEND` must be explicitly declared (no silent defaults).
   - Commercial deployment discriminator is `APP_RUNTIME_PROFILE` (never `NODE_ENV`).
   - Showcase environments (`APP_RUNTIME_PROFILE=showcase`) may configure `APP_DATA_BACKEND=demo` or `APP_DATA_BACKEND=postgres`.
   - Production environments (`APP_RUNTIME_PROFILE=production`) **must configure** `APP_DATA_BACKEND=postgres`.
   - Backend initialization and readiness probes (`/api/ready`) **fail closed with a configuration error** if `APP_RUNTIME_PROFILE=production` and `APP_DATA_BACKEND` is set to `demo`.
   - When `APP_DATA_BACKEND=postgres`, Route Handlers instantiate production domain repositories backed by Prisma transactions and PostgreSQL 17. Demo endpoints, scenario controls, showcase fixtures, and localStorage adapters are completely excluded from and unreachable within the production deployment.
3. **Showcase Isolation:** The existing interactive demo, localStorage persistence, and Playwright acceptance tests remain completely isolated and functional until production vertical slices replace them.

---

## 3. Identity, Roles & Authorization Model

### Separation of Identity and Organizational Claims

A single `role` enum on a user table is fundamentally incapable of modeling multi-sided automotive marketplaces. One physical person may be:

- A car owner booking personal vehicle maintenance;
- A workshop manager at Provider Branch A;
- A regional sales agent managing merchant onboarding;
- An operations analyst reviewing commission disputes.

```mermaid
erDiagram
    IDENTITY ||--o| CUSTOMER_PROFILE : has
    IDENTITY ||--o{ ORGANIZATION_MEMBERSHIP : holds
    IDENTITY ||--o{ INTERNAL_STAFF_MEMBERSHIP : holds
    IDENTITY ||--o{ SESSION : establishes
    IDENTITY ||--o{ MFA_ENROLLMENT : registers

    ORGANIZATION_MEMBERSHIP ||--o{ BRANCH_ASSIGNMENT : assigned_to
    ORGANIZATION_MEMBERSHIP ||--o{ ROLE_ASSIGNMENT : granted
    INTERNAL_STAFF_MEMBERSHIP ||--o{ ROLE_ASSIGNMENT : granted
    ROLE_ASSIGNMENT }|--|| PERMISSION : bundles
```

### Core Entities:

1. `Identity`: The core authentication subject (E.164 phone number with Egypt `+20` validation, verified status, active/suspended flag, created_at).
2. `CustomerProfile`: Consumer-specific attributes (preferred language: `ar` or `en`, notification preferences).
3. `ProviderOrganizationMembership`: Junction linking an `Identity` to a `ProviderOrganization` (merchant legal entity), with employment status and title.
4. `BranchAssignment`: Scopes provider staff to specific physical workshop locations (`ProviderBranch`). Staff cannot check in or complete reservations booked at branches they are not actively assigned to.
5. `InternalStaffMembership`: Links an `Identity` to internal departments (`SALES`, `OPERATIONS`, `FINANCE`, `SUPPORT`, `PLATFORM_ADMIN`).
6. `RoleAssignment`: Role bound to an identity within a specific organizational or internal scope.
7. `Permission`: Fine-grained permission strings (e.g., `offers:draft:create`, `offers:draft:approve`, `reservations:check_in`, `reservations:complete`, `settlements:batch:generate`).
8. `Session`: Server-managed session record (session ID, identity ID, hashed token, IP address, user agent, absolute expiry, idle expiry, revoked flag).
9. `MfaEnrollment`: Multi-factor authentication factors (encrypted TOTP secret at rest, individually hashed single-use recovery codes, enrolled timestamp, last used timestamp). MFA is mandatory for all provider staff and internal personnel.

### Personal Data Minimization (Vehicle Identification Policy)

To support data minimization and reduce privacy risk, subject to validation by Egyptian counsel, **vehicle plate numbers are strictly excluded from the MVP**.

- Service compatibility depends exclusively on: **Vehicle Make**, **Vehicle Model**, **Model Year**, and **Engine/Transmission Type**.
- Personal identifier data is not collected from customers without an approved operational and legal justification.

---

## 4. Authentication & Session Strategy

### Passwordless Architecture & Session Cookie Policy

The MVP eliminates application passwords entirely. Passwords introduce significant support friction for workshop personnel, present credential-stuffing vulnerabilities, and add unnecessary credential storage compliance burdens.

1. **Customer Authentication:** Passwordless phone OTP via an abstracted messaging adapter (`OtpGatewayAdapter`).
2. **Internal & Provider Staff Authentication:** Phone OTP combined with mandatory Multi-Factor Authentication (TOTP authenticator app or hardware token).
3. **Session Transport & Cookie Decision:** A single, strictly documented cookie policy:
   - `Secure: true` (HTTPS only);
   - `HttpOnly: true` (inaccessible to browser JavaScript);
   - `SameSite: "Lax"`;
   - Narrow `Path: "/"`;
   - Explicit `Domain` handling aligned with host;
   - Cryptographically random 256-bit session tokens with database-hashed tokens (`sha256(token)`);
   - Session rotation upon authentication, privilege changes, and explicit refresh;
   - 2-hour idle timeout, 14-day absolute maximum lifetime.
4. **CSRF & Request Integrity:**
   - Origin validation and Fetch Metadata headers (`Sec-Fetch-Site`, `Sec-Fetch-Mode`) verified on all mutating endpoints.
   - Synchronizer CSRF tokens required for sensitive state mutations.
5. **Credential Protection at Rest:**
   - TOTP secrets are encrypted at rest using AES-256-GCM with keys managed outside the database.
   - Backup recovery codes are individually hashed with Argon2id and marked consumed upon single use.
   - Managed authentication and OTP vendor selection remain subject to a separate evidence gate evaluating delivery reliability, fraud controls, and pricing.

---

## 5. Reservation Lifecycle & Dispute State Machine

The reservation aggregate adheres strictly to the defined business lifecycle. Credential states (such as active PINs) are metadata attributes of the reservation, not top-level business states.

```mermaid
stateDiagram-v2
    [*] --> draft : Customer initiates booking
    draft --> confirmed : Slot reserved & pass generated (Rev 1)
    draft --> expired : Slot holding window elapses (15 min)

    confirmed --> checked_in : Provider scans check-in pass at workshop (Rev 2)
    confirmed --> cancelled : Customer cancels before appointment window (Rev 2)
    confirmed --> no_show : Ops/system marks no-show after grace period (Rev 2)

    checked_in --> completed : Provider submits verified PIN (Rev 4)
    checked_in --> disputed : Dispute case opened during visit (Rev 3)
    checked_in --> cancelled : Provider/Customer agreed cancellation (Rev 3)

    disputed --> resolved_completed : Ops confirms service fulfillment (Rev 4)
    disputed --> resolved_cancelled : Ops voids service with compensating ledger entry (Rev 4)

    completed --> [*] : Commission Accrued (Terminal)
    resolved_completed --> [*] : Accrual Confirmed (Terminal)
    resolved_cancelled --> [*] : Compensating Reversal Recorded (Terminal)
    cancelled --> [*] : Slot Released (Terminal)
    no_show --> [*] : Penalty Counted (Terminal)
```

### Business State Invariants:

1. `draft`: Ephemeral reservation during slot selection and vehicle compatibility verification.
2. `confirmed`: Reservation confirmed by customer. Generates the discount pass. Revision = 1.
3. `checked_in`: Customer has arrived at the workshop; provider scanned the single-use check-in pass. Revision = 2.
4. `completed`: Mutually confirmed fulfillment. Customer provided 6-digit confirmation code; provider entered matching code. Commission receivable created. Terminal state. Revision = 4.
5. `cancelled`: Reservation cancelled by customer prior to appointment cutoff, or cancelled jointly. Terminal state.
6. `expired`: Draft or unconfirmed reservation abandoned. Terminal state.
7. `no_show`: Customer failed to arrive within the scheduled appointment window plus the mandatory 60-minute grace period. **Workshop staff cannot unilaterally mark a reservation as `no_show`**; staff may only log an arrival failure request, which is finalized by the automated background scheduler or operations team after the grace period expires.
8. `disputed`: Formal dispute case attached to reservation. Handled by operations console:
   - **Outcome A (`resolved_completed`):** Operations confirms service scope was fulfilled; commission accrual stands.
   - **Outcome B (`resolved_cancelled`):** Operations voids service due to merchant default/overcharge; a compensating ledger credit entry is created to reverse the commission receivable. Existing financial accruals are **never deleted or silently modified**.

---

## 6. Pass & PIN Security Architecture

### Check-in Pass (Arrival Authentication)

- **Token Generation:** 128-bit cryptographically secure random token (URL-safe base64).
- **Storage:** Only the cryptographic hash (`sha256(token)`) is persisted in the database. Plaintext is never stored.
- **Payload Format:** A versioned non-URL QR payload:
  ```text
  wcpass:v1:<opaque_token>
  ```
  Raw bearer tokens are **never embedded in URLs** (e.g. `https://waffarhacars.com/p/...`) to prevent leakage into HTTP access logs, proxy caches, monitoring tools, or browser histories. The provider terminal scans the payload and transmits it in an authenticated POST request body.
- **Human Fallback Code:** An independently generated 6-character uppercase alphanumeric code (excluding ambiguous characters `0, O, 1, I`), stored only as a keyed hash, branch- and reservation-bound, rate-limited, attempt-limited, single-use, and fully audited.
- **Binding & Validity:** Bound strictly to `reservation_id` and `provider_branch_id`. Valid only from `scheduled_start - 30 minutes` until `scheduled_end + 60 minutes`.
- **Consumption:** Atomically invalidated upon first successful check-in or cancellation.

### Completion Confirmation Code (Mutual Fulfillment Settlement)

- **Nature:** A 6-digit low-entropy human confirmation code (`000000`–`999999`) generated on demand only after status is `checked_in`. Its security relies on short validity, keyed server verification, strict attempt limits, authenticated provider staff, and branch scoping.
- **Keyed Verification Mechanism (HMAC-SHA-256):**
  - Stored as an HMAC-SHA-256 hash using a dedicated secret key managed via environment/secret manager (`PIN_HMAC_SECRET`).
  - Stored along with an active `key_version`.
  - Supports key rotation by allowing verification against both current and immediately preceding key versions.
  - Constant-time comparison (`crypto.timingSafeEqual`) enforced to prevent timing side-channel attacks.
- **Time-to-Live & Lockout:** Valid for exactly 10 minutes from issuance. Maximum 3 failed entry attempts permitted. On the 3rd failed attempt, the credential is permanently locked, and the reservation is flagged for operational review.
- **Zero Offline Settlement:** Completion commands require live connection to the backend. Offline client-side tokens are explicitly prohibited from generating commission receivables. In connectivity outages, staff follow the Operations-Assisted Exception SOP requiring dual-party physical documentation and later manual reconciliation.

---

## 7. Atomic Completion & Financial Transaction Engine

### Strict Financial Arithmetic Policy

To prevent IEEE-754 floating-point inaccuracies, currency conversions, and round-trip calculation drift:

1. All currency values are strictly stored and computed as **integers representing minor units (piastres)** (`1 EGP = 100 piastres`) using native TypeScript `BigInt`.
2. Commission rates are stored as **integer basis points** (`1% = 100 bps`, `10% = 1000 bps`, `100% = 10000 bps`) with an enforced range of `0` to `10,000`. Basis points are converted to `BigInt` only for arithmetic multiplication.
3. JavaScript `Number` and `Math.round` are **strictly forbidden** in financial calculations.
4. **Deterministic Integer Half-Up Rounding Policy:**
   $\text{commissionMinor} = \left\lfloor \frac{\text{customerPriceMinor} \times \text{commissionBasisPoints} + 5000\text{n}}{10000\text{n}} \right\rfloor$

### Atomic Completion Transaction Specification

Rather than relying on unverified speculative ORM pseudo-code, production completion commands adhere to this strict transactional specification and execution contract:

#### Idempotency & Concurrency Invariants:

1. **Unique Idempotency Scope:** Every command is scoped to the tuple `(actor_id, operation, idempotency_key)` with a unique database constraint.
2. **Canonical Request Fingerprint:** A SHA-256 digest computed over the normalized, sorted request payload: `sha256(canonical_json(payload))`.
3. **Fingerprint Conflict Policy:** Retrying a scoped idempotency key with a differing request fingerprint is immediately rejected with HTTP 409 Conflict.
4. **Failure Persistence & Atomic Rate-Limiting:**
   - Expected domain failures that require persistent state mutations (specifically, an invalid confirmation code attempt) must atomically persist both the incremented `failed_attempts` count and the stored failure response in the idempotency record.
   - Retrying the same wrong-code request returns the cached failure response without incrementing the failure counter a second time.
5. **Infrastructure Rollback:** Unexpected infrastructure exceptions (database connectivity, deadlock aborts, constraint violations) roll back all transactional writes.
6. **Replay Determinism:** Retrying a completed transaction with the identical fingerprint returns the committed result payload without re-executing business logic.
7. **Defense in Depth:** The database enforces an immutable `UNIQUE(reservation_id)` constraint on both `completion_records` and `commission_accruals`, ensuring impossible duplicate receivables even under hypothetical isolation breakdowns.

#### Strict 13-Step Transaction Execution Sequence:

1. **Authenticate Actor:** Verify caller session and identity outside the database transaction.
2. **Validate Request Shape:** Validate parameters (`reservationId`, 6-digit confirmation code, `expectedRevision`, `idempotencyKey`) via Zod schemas outside the transaction.
3. **Begin Transaction:** Open an explicit PostgreSQL transaction at `READ COMMITTED` with consistent row-level locking (`FOR UPDATE`).
4. **Atomically Claim Idempotency Key with Lease:** Execute an atomic claim including a bounded 60-second lease to guarantee no failure leaves a permanent unresolvable `PENDING` state. An expired `PENDING` claim may be reclaimed **only when the request fingerprint strictly matches**, preventing any differing payload from taking over or overwriting the original fingerprint:
   ```sql
   INSERT INTO idempotency_records (actor_id, operation, idempotency_key, request_fingerprint, status, created_at, expires_at)
   VALUES ($1, 'RESERVATION_COMPLETE', $2, $3, 'PENDING', NOW(), NOW() + INTERVAL '60 seconds')
   ON CONFLICT (actor_id, operation, idempotency_key) DO UPDATE
     SET expires_at = NOW() + INTERVAL '60 seconds'
     WHERE idempotency_records.status = 'PENDING'
       AND idempotency_records.request_fingerprint = EXCLUDED.request_fingerprint
       AND idempotency_records.expires_at < NOW()
   RETURNING id, status, request_fingerprint, response_payload, expires_at;
   ```
5. **Resolve Idempotency State & Enforce Deterministic Failure Handling:**
   - If row was not inserted or updated: load existing claim.
   - If existing fingerprint does not match incoming fingerprint: abort immediately with HTTP 409 Conflict without altering state or lease. A differing fingerprint must never overwrite the stored fingerprint, even after lease expiry.
   - If existing status is `COMPLETED`: commit/close and return cached `response_payload`.
   - If existing status is `PENDING` and unexpired: reject concurrent in-flight command with HTTP 409 Conflict.
   - **Deterministic Resolution Contract (No Permanent PENDING Records):**
     1. **Wrong confirmation code (requires aggregate state mutation):** Commit the incremented `failed_attempts` and store the cached error response (HTTP 401 / HTTP 423) with status `COMPLETED` so subsequent identical retries return the memoized lockout/error without double-incrementing attempts.
     2. **Other handled errors without required state mutation (e.g., authorization rejection, branch mismatch, invalid revision):** Explicitly remove the newly claimed idempotency record (`DELETE FROM idempotency_records WHERE id = $claim_id`) before returning the error response, ensuring authorization or prerequisites may be reevaluated on future requests.
     3. **Successful result:** Mark status as `COMPLETED` with the success payload.
     4. **Unexpected infrastructure error:** Transaction `ROLLBACK` automatically drops the uncommitted claim.
     5. Under this contract, no transaction may commit a permanently unresolved `PENDING` record, and ambiguous `FAILED or COMPLETED` policies are strictly avoided.
6. **Lock Reservation Aggregate:** Execute `SELECT ... FROM reservations WHERE id = $1 FOR UPDATE` (ensuring consistent parent-first lock ordering across all mutation routes).
7. **Verify Authorization & Scoping:** Query active `provider_staff_assignments` matching the reservation's exact `provider_organization_id` and `provider_branch_id`, requiring the `reservations:complete` permission claim.
8. **Lock Completion Credential:** Execute `SELECT ... FROM completion_credentials WHERE reservation_id = $1 FOR UPDATE`.
9. **Evaluate Business & Expiry Rules:** Verify reservation status is `checked_in`, current revision matches `expectedRevision`, credential is not consumed, attempts < 3, and credential is not expired.
10. **Process Expected Domain Failures:** If confirmation code verification fails:
    - Increment `failed_attempts`.
    - If attempts reach 3: transition credential to `LOCKED`.
    - Update idempotency record status to `COMPLETED` storing the error payload.
    - Commit transaction and return HTTP 401 / HTTP 423.
11. **Apply Success Mutations:** If confirmation code is valid:
    - Advance reservation status to `completed` and increment revision to `currentVersion + 1`.
    - Mark credential as `consumed`.
    - Insert immutable `completion_records` row (`amount_paid_piastres`, staff ID, timestamp).
    - Insert unique `commission_accruals` row with integer half-up commission piastres.
    - Insert immutable `audit_events` record.
    - Insert `outbox_events` record for asynchronous notification dispatch.
    - Update idempotency record status to `COMPLETED` with the success payload.
12. **Commit Transaction:** Commit all atomic operations in a single commit.
13. **Return Response:** Return the committed response payload to the caller with HTTP 200 OK.

### Mandatory Automated Verification Suite for Completion Engine:

1. **Simultaneous Same Key & Same Payload:** Assert exactly one execution succeeds and the parallel request receives the cached success payload.
2. **Same Key with Different Payload:** Assert rejection with HTTP 409 Conflict without altering reservation state.
3. **Competing Commands Racing for One Reservation:** Assert one succeeds (advancing to `currentVersion + 1`) and the competing command fails with revision conflict (HTTP 409).
4. **Staff Assigned to Multiple Branches:** Assert completion is permitted only when staff assignment matches the reservation's specific booking branch.
5. **Staff from Different Provider Organization:** Assert rejection with HTTP 403 Forbidden.
6. **Expired Code:** Assert rejection with HTTP 410 Gone; reservation remains `checked_in`.
7. **Third Failed Attempt:** Assert credential lockout; attempts count frozen at 3; operational alert recorded; retries return cached lockout.
8. **Duplicate Accrual Constraint:** Database test asserting that inserting a duplicate `commission_accruals` row throws a unique constraint error.
9. **Rollback Integrity:** Assert full rollback of reservation revision and completion records if outbox or audit table insertion fails.

---

## 8. Relational Data Model (Complete Entity Architecture)

Standard UUIDv4 primary keys exclusively for all entities in the MVP, integer minor units, and strict foreign-key integrity.

### Structural Entity Inventory:

1. `identities`: User identity table (phone, verified status, active flag).
2. `customer_profiles`: Car owner profile and notification preferences.
3. `provider_organizations`: Legal workshop entity, commercial registry, tax number.
4. `provider_branches`: Workshop facility, coordinates, active flag, operating hours.
5. `organization_memberships`: Ties identities to provider organizations. **Built in PR 5A as `provider_staff_memberships`** — the `provider_` prefix matches the rest of the schema and says whose staff these are. Section 7 step 7 calls the pair `provider_staff_assignments`; the two names in this document were never consistent, and the built names supersede both.
6. `branch_assignments`: Restricts staff to authorized physical branches. **Built in PR 5A as `provider_branch_assignments`.** Rather than a trigger, both foreign keys are composite — `(membershipId, providerOrganizationId)` and `(branchId, providerOrganizationId)` — so assigning an employee to another company's branch is rejected by the database itself and cannot be reached by any code path.
7. `internal_staff_memberships`: Internal operations, sales, finance roles.
8. `role_assignments`: Binds fine-grained permissions to identities.
9. `sessions`: Active server-side sessions with token hashes and expirations.
10. `mfa_enrollments`: Encrypted TOTP secrets and hashed recovery codes.
11. `service_categories`: Catalog taxonomies (e.g. brakes, periodic maintenance).
12. `service_definitions`: Fixed-scope standard service items.
13. `vehicle_makes`: Supported automotive brands.
14. `vehicle_models`: Models, generation years, engine/transmission variants.
15. `customer_vehicles`: Customer garage entries (Make, Model, Year, Fuel — **no license plate numbers**).
16. `offers`: Merchant offers linking services to branches.
17. `offer_revisions`: Maker-checker pricing versions (`draft`, `pending_approval`, `active`, `rejected`).
18. Price/commercial evidence packet IDs, evidence type/date, and reviewer attestations are stored on immutable offer revisions. This is a reference and human-attestation workflow only; PR 3C-A has no file upload, evidence storage, or programmatic file verification.
19. `reservations`: The core transactional aggregate.
20. `reservation_snapshots`: Immutable snapshot of price, inclusions, exclusions at booking.
21. `discount_check_in_passes`: Opaque arrival check-in token hashes and appointment window constraints.
22. `check_in_events`: Check-in arrival records.
23. `completion_credentials`: Domain-separated HMAC-SHA256 signature with key version, attempt counters, and expiration.
24. `completion_records`: Mutual fulfillment receipts (`UNIQUE(reservation_id)`).
25. `commission_accruals`: Financial receivables (`UNIQUE(reservation_id)`).
26. `dispute_cases`: Formal dispute tracking attached to reservations.
27. `settlement_batches`: Periodic billing statements generated for merchants.
28. `settlement_line_items`: Ledger mapping accruals to settlement invoices.
29. `verified_reviews`: Ratings and reviews strictly guarded by verified completion.
30. `idempotency_records`: Idempotent command deduplication. **Deliberately not built.** Reservations, offers and publications already deduplicate through a command row written inside the same transaction as its outcome, so a rollback removes the claim with the work. The `PENDING` claim and 60-second lease specified in section 7 exist to resolve a crash that leaves a claim stranded — a state this idiom cannot reach. PR 5A's check-in therefore extends `reservation_commands` with a `CHECK_IN` action instead of introducing a second, heavier mechanism for a problem that does not arise here.
31. `audit_events`: Immutable audit trail for all aggregate mutations.
32. `outbox_events`: Transactional outbox events for messaging and analytics.

---

## 9. Sanitized Health, Liveness & Readiness Endpoints

To protect system topology from adversarial reconnaissance, public health checks must not expose internal details, database error messages, memory usage, or server uptimes.

### `/api/live` (Liveness Probe)

- **Purpose:** Verifies that the Node.js application process is running and accepting HTTP requests.
- **Access:** Public / Unauthenticated.
- **Success Response:** HTTP `200 OK`
  ```json
  { "status": "alive" }
  ```

### `/api/ready` (Readiness Probe)

- **Purpose:** Verifies that critical backend dependencies (PostgreSQL connection pool) are initialized and responsive.
- **Access:** Restricted at the network/platform layer (accessible only to internal load balancers or orchestrators).
- **Execution:** Executes a fast ping query (`SELECT 1`).
- **Success Response:** HTTP `200 OK`
  ```json
  { "status": "ready" }
  ```
- **Degraded / Failure Response:** HTTP `503 Service Unavailable`
  ```json
  { "status": "unready" }
  ```
  _Note:_ The HTTP response body is strictly sanitized. Connection pool errors, query exceptions, or stack traces are **never** returned in the HTTP response; they are emitted exclusively to internal structured telemetry logs.

---

## 10. Objective Deployment Evaluation Framework

Infrastructure selection will follow a rigorous, scored evaluation once live benchmark measurements from Cairo networks are obtained.

### 9-Point Evaluation Matrix

| Evaluation Criteria                             | Weight | Target Metric / Evaluation Standard                                                                                            |
| :---------------------------------------------- | :----: | :----------------------------------------------------------------------------------------------------------------------------- |
| **1. Customer Latency (Cairo RTT)**             |  20%   | Measured round-trip time across Egyptian mobile providers (Vodafone, Orange, WE, Etisalat). Target: < 60ms median.             |
| **2. Co-Location of App & DB**                  |  15%   | Application containers and database clusters within same low-latency VPC (< 2ms inter-tier latency).                           |
| **3. Egypt Privacy Compliance**                 |  15%   | Privacy and data-residency assessment to support data minimization and risk reduction, subject to Egyptian counsel validation. |
| **4. Backups & PITR Recovery**                  |  10%   | Automated daily snapshots, continuous WAL archiving, Point-in-Time Recovery with RPO < 5 min, RTO < 1 hour.                    |
| **5. Availability & Infrastructure SLA**        |  10%   | Contractual uptime SLA >= 99.95% with multi-zone failover.                                                                     |
| **6. Operational Effort & Team Overhead**       |  10%   | Fully managed database and zero-ops container orchestration to minimize ongoing systems maintenance.                           |
| **7. Total Cost of Ownership (Pilot vs Scale)** |  10%   | Predictable monthly pricing during initial Cairo pilot (under $200/mo) with transparent scaling tiers.                         |
| **8. Portability & Data Export**                |   5%   | Standard PostgreSQL dumps and non-root OCI-compliant Docker containers preventing vendor lock-in.                              |
| **9. Incident Support & Response**              |   5%   | 24/7 automated platform alerting and rapid enterprise technical support response.                                              |

### Benchmark Execution Plan:

Before PR 6 (Production Deployment), network probes will be executed against test endpoints across target candidates (AWS eu-central-1 Frankfurt, AWS me-central-1 UAE, DigitalOcean Frankfurt, OVH, and local Egyptian cloud providers) to populate the matrix with verified measurements.

---

## 11. Production/Demo Separation Architecture & Acceptance Tests

A runtime environment variable alone does not prove demo code is excluded from a production bundle. The architecture establishes strict architectural and build-level separation:

### Build-Level & Architectural Separation:

1. **Separate Import & Entry Boundaries:** Production route handlers and server actions import only production repository implementations. Demo repositories, mock scenario stores, and localStorage adapters are isolated under dedicated demo modules and excluded from production compilation graphs.
2. **No Production Fixture Leaks:** Production database migrations and production runtime bundles contain zero demo seed fixtures, hardcoded scenario data, or test account credentials.
3. **Route & Component Tree Exclusion:** All demo drawer components, scenario pickers, and debug simulation endpoints are guarded by build-time tree shaking and respond with HTTP 404 in production mode.
4. **Source & Bundle Scan Gate:** CI includes an automated bundle inspection script scanning production build artifacts for prohibited demo tokens (`DEMO_SCENARIOS`, `LocalDemoRepository`).
5. **Zero Client Trust:** Security and repository selection boundaries are enforced 100% on the server; no security decision relies on browser-visible headers, cookies, or localStorage state.

### Automated Acceptance Tests:

1. **Production Refuses Demo Backend:** Assert application container crashes on startup if `NODE_ENV=production` and `APP_DATA_BACKEND=demo`.
2. **Production Refuses Missing Database:** Assert application container crashes on startup if `DATABASE_URL` is missing.
3. **Browser Cannot Dictate Backend:** Assert tampering with client storage or headers cannot force a database-backed environment into demo mode.
4. **Demo Endpoints & Controls Excluded:** Assert `/api/demo/*` and demo scenario components return HTTP 404 in production builds.
5. **Zero Fixture Contamination:** Assert production database migrations contain zero demo seed records or mock provider data.
6. **Error Sanitization:** Assert production HTTP 500 error responses never leak database table names, column names, connection strings, or stack traces.

---

## 12. PR-by-PR Implementation Sequence

The transition from the clickable showcase to the production backend is split into reviewable slices. Provider onboarding backend (PR 3A) and its internal UI (PR 3B) are complete, as are PR 3C-A (controlled service catalogue and non-publishing offer approval API) and PR 3C-B (staff offer UI). Approval is not customer publication.

PR 4 is split in practice. Customer vehicles and compatible-offer discovery shipped first, together with offer publication and verified fitment. The reservation, immutable commercial snapshot and discount check-in pass follow in a second slice, which also adds `provider_branches.concurrentCapacity` and enforces it transactionally. Two deviations from this document are deliberate there: reservations are created directly as `confirmed` rather than through a `draft` slot hold, because no customer UI yet exists to hold a slot for, and a pass is rotated on each request rather than redisplayed, because only its digest is stored.

```mermaid
graph TD
    PR0["PR 0: Runtime, CI & Repository Hardening (Gate 0)"] --> PR1["PR 1: Database Foundation & Health Infrastructure"]
    PR1 --> PR2["PR 2: Identity, Sessions, MFA & RBAC"]
    PR2 --> PR3A["PR 3A: Provider/Branch Onboarding API"]
    PR3A --> PR3B["PR 3B: Staff Onboarding UI"]
    PR3B --> PR3CA["PR 3C-A: Controlled Catalog + Offer Approval API"]
    PR3CA --> PR3CB["PR 3C-B: Bilingual Staff Offer UI"]
    PR3CB --> PR4["PR 4: Vehicles, Discovery, Reservation & Pass"]
    PR4 --> PR5A["PR 5A: Provider Staff Identity & Workshop Check-in"]
    PR5A --> PR5B["PR 5B: Completion Code & Commission Accrual"]
    PR5B --> PR6["PR 6: Commission Statements, Reconciliation & Support Console"]
```

### PR 0: Runtime, CI & Governance (Gate 0 — Current)

- **Scope:** Node 24 LTS, Next 16.3.5, Vitest 5, zero-vulnerability audit, CI action modernization, custom E2E runner, governance policies.
- **Exclusions:** No database or production API implementation.

### PR 1: Database Foundation & Health Infrastructure

- **Business Outcome:** Production-ready Prisma 7 configuration, PostgreSQL 17 local test environment, database migration pipeline, sanitized health probes, and operational runbook.
- **Schema Changes:** Baseline reviewed initial migration. No premature application tables.
- **API Contracts:** `/api/live` (liveness) and `/api/ready` (readiness).
- **Test Strategy:** Automated integration tests verifying container startup, schema migration, connection pool recovery, and sanitized probe responses.
- **Rollback & Migration Policy:** Standard git revert for application code. Database schema changes adhere strictly to the expand/contract pattern with forward-fix as the default operational recovery path; `prisma migrate resolve` is utilized solely for unblocking failed migrations, while verified hosting provider backups and Point-In-Time Recovery (PITR) govern destructive disaster recovery (no automatic general-purpose `DOWN` procedure guarantee).

### PR 2: Identity, Sessions, MFA & RBAC

- **Business Outcome:** Phone OTP authentication abstraction, secure session management, role/branch authorization guards, and MFA enrollment for workshop/internal staff.
- **Schema Changes:** `identities`, `customer_profiles`, `provider_organizations`, `organization_memberships`, `branch_assignments`, `internal_staff_memberships`, `sessions`, `mfa_enrollments`.
- **API Contracts:** `/api/v1/auth/otp/request`, `/api/v1/auth/otp/verify`, `/api/v1/auth/session`, `/api/v1/auth/logout`.
- **Test Strategy:** Unit tests for OTP rate-limiting and E.164 phone normalization; integration tests for session rotation and cookie security flags.

### PR 3A / PR 3B: Provider Onboarding Backend and Staff UI

- **Business Outcome:** Sales-managed provider and branch onboarding with individual Operations vetting; an internal UI for that workflow.
- **Status:** Implemented in earlier slices. `ACTIVE` means provider/branch vetting passed; it does not mean customer publication.

### PR 3C-A: Controlled Catalog and Offer Approval API

- **Business Outcome:** Operations-managed bilingual service definitions and Sales-entered fixed-scope offer revisions, submitted to Operations for approval.
- **Scope:** Four seeded broad categories only; no provider-specific services, prices, or offers are seeded. General-repair definitions are quote-only. Accessories require an SKU. Offer approval sets an internal approved-revision pointer only and never makes the offer public.
- **Schema:** `service_categories`, `service_definitions`, `offers`, `offer_revisions`; evidence references and attestations live on the revision. EGP values are integer piastres; the commission basis/rate is stored from explicit provider agreement, with no accrual or automatic 10% change.
- **API Contracts:** `GET /api/v1/staff/catalog/services`; `POST/PATCH /api/v1/staff/ops/catalog/services`; `POST/GET /api/v1/staff/offers`; `PATCH /api/v1/staff/offers/:offerId/revisions/:revisionId`; submit, pending-review, approve and reject routes under `/api/v1/staff`.
- **Evidence Limit:** Sales records an opaque internal packet ID, type, date and price basis. Operations attests to personally inspecting the packet and verifying price, scope and provider consent. The app does not store or fetch underlying files. A company-controlled packet repository, Operations access and named retrieval/retention owner are mandatory launch prerequisites and remain unresolved until designated.
- **Test Strategy:** Authenticated API tests with real session resolution and PostgreSQL 17; maker-checker, immutable revisions, row locking, duplicate request retries, audit rollback, branch deactivation races, and final persistent-state assertions.

### PR 3C-B: Bilingual Staff Offer UI

- **Business Outcome:** Sales and Operations use the PR 3C-A APIs through a bilingual internal workflow. No customer discovery or publication.

### PR 4: Customer Vehicles, Discovery, Reservation & Pass

- **Business Outcome:** Customer garage profiles, compatible offer search, slot locking, and discount check-in pass generation with immutable commercial snapshots.
- **Schema Changes:** `vehicle_makes`, `vehicle_models`, `customer_vehicles`, `reservations`, `reservation_snapshots`, `discount_check_in_passes`.
- **API Contracts:** `/api/v1/customer/vehicles`, `/api/v1/offers`, `/api/v1/reservations`, `/api/v1/reservations/:id/pass`.
- **Test Strategy:** Concurrency tests for slot double-booking; immutability tests asserting reservation snapshot preserves agreed price and scope.

### PR 5: Workshop Check-In, Mutual PIN Settlement & Outbox

Split into two slices. The money transaction deserves a change that is only about money, and
check-in turned out to need something this plan never scheduled: a provider-side staff identity.
Sections 8.5 and 8.6 list the tables for one, but no PR built them, while section 7 step 7 already
assumed them. PR 5A closes that gap, so the authorization on `/api/v1/provider/*` can be written
honestly rather than assumed.

#### PR 5A: Provider staff identity and workshop check-in — **done**

- **Business Outcome:** A workshop employee, scoped to one provider and to the branches they are
  assigned, signs in and checks a customer in — by scanned QR token or by the spoken fallback code
  — moving the reservation to `CHECKED_IN` exactly once and consuming the pass atomically.
- **Schema Changes:** `provider_staff_memberships`, `provider_branch_assignments`,
  `check_in_events`. Audit events go to the existing `security_audit_events`; no `audit_events`
  table was added.
- **API Contracts:** `POST /api/v1/provider/check-in`,
  `POST|GET /api/v1/staff/providers/:id/staff` (ops-only provisioning, behind the new
  `provider_staff:read` and `provider_staff:manage` permissions).
- **Decisions of record:**
  - An unknown pass and a pass issued at a branch the scanner does not work return the identical
    `PASS_NOT_RECOGNISED`. Telling them apart would let an employee probe for arrivals at other
    branches. The real reason is written to the audit trail, where operations can see it.
  - The command fingerprint covers the keyed HMAC of a fallback code, never the code itself: six
    characters over a 32-symbol alphabet is about 10^9 possibilities, so an unkeyed digest in a
    readable table would be recoverable offline.
  - The reservation id is reachable only through the pass, so the first read of the pass cannot be
    locked. Correctness rests on re-verifying the pass after both `FOR UPDATE` locks are held.
  - One employer per identity (`userId` is unique on the membership), which keeps the
    authorization check single-valued.
  - A workshop employee also holds a `CustomerProfile`, because `callbackOnVerification` upserts
    one for every phone sign-in. That is correct — an employee may own a car — and it is why
    authorization keys off the membership and never off the absence of a customer profile.
- **Test Strategy:** Two terminals scanning one pass concurrently yield exactly one `CHECKED_IN`
  and one `CheckInEvent`; branch-scope and cross-provider refusals; the fallback lockout at its
  boundaries; window edges; rotated, consumed and cancelled cases; replay of both a committed and
  a refused command.

#### PR 5B: Completion confirmation code and commission accrual — **done**

- **Business Outcome:** The customer reveals a six-digit code on their phone and reads it to
  the workshop, which enters it. The reservation becomes `COMPLETED` and the platform's
  commission is accrued in the same transaction, so a completed job without a receivable —
  or a receivable without a completed job — cannot exist.
- **Schema Changes:** `completion_credentials`, `completion_records`, `commission_accruals`;
  `PIN_HMAC_SECRET`; `IMPLEMENTED_STATUSES` gains `COMPLETED`.
- **API Contracts:** `POST /api/v1/reservations/:id/completion-code` (customer),
  `POST /api/v1/provider/complete` (workshop staff).
- **Decisions of record:**
  - **Commission accrues on the frozen snapshot, never on the amount paid.** The rate was
    agreed for the job the platform brokered. Charging on extras sold at the counter would
    claim commission on work it did not introduce, and deriving the bill from a figure the
    payer reports would let the payer choose what it owes. `amountPaidMinor` is recorded in
    `completion_records` for reconciliation and deliberately does not reach the accrual.
  - The accrual is **recomputed from the frozen figures and checked against the frozen
    result** rather than copied. If the two disagree, the snapshot was written under a
    different rule than the one in force, and the transaction aborts instead of posting
    whichever number happened to be stored.
  - A **separate `PIN_HMAC_SECRET`**. The pass secret is exercised by every scanner on every
    arrival; this one guards the step that creates a receivable, so compromising the busier
    credential must not also forge completions. The env validator holds it to the same
    strength rules and requires it to be distinct from all six other secrets.
  - The code is only revealable **once the car is checked in**: before that there is nothing
    to confirm, and a code read off a phone early could close a job that never happened.
  - Revealing again **supersedes** the previous code rather than returning it, because only a
    keyed digest is stored. This is also what rescues a customer from a lockout: three wrong
    entries lock the credential, and a fresh reveal issues a clean one.
  - The command fingerprint covers the **keyed HMAC** of the code. Six digits is a million
    guesses, so an unkeyed digest in a readable table would be reversed instantly.
- **Deliberately deferred — `outbox_events`.** Nothing consumes it: there is no notification
  dispatcher in the MVP, so the table would only accumulate rows. The spec's rollback test
  for a failing outbox insert is covered in substance by the audit insert, which runs inside
  the same transaction. It belongs with whatever first needs to send a message.
- **Test Strategy:** Two terminals completing one visit concurrently yield exactly one
  accrual; a duplicate accrual is refused by the primary key, tested directly against the
  database; payment above and below the quote both accrue the agreed figure; the lockout at
  its boundaries and recovery by re-reveal; expired and superseded codes; cross-provider and
  sister-branch refusals; replay of both a committed and a refused command.

#### PR 5C: Workshop reception terminal — **done**

- **Business Outcome:** The workshop side becomes reachable by a person. Until this slice, PR
  5A and 5B had working endpoints and no interface: `src/app/provider/check-in/page.tsx` was
  still the demo mock it had been since the showcase baseline, so nothing an employee could
  press reached the real API.
- **Schema Changes:** None. This slice adds no tables and no secrets.
- **API Contracts:** `GET /api/v1/provider/worklist` — the employee's branches and the cars
  expected or present at them, in one call.
- **Surface:** `/provider/terminal`, a client screen listing the worklist with the two actions
  the endpoints already supported: check in by scanned pass or spoken code, and close a visit
  by six-digit code plus the amount paid.
- **Decisions of record:**
  - **No new sign-in.** Provider staff authenticate through the same phone-OTP flow as
    customers, because `providerStaffActor` requires only a verified phone session plus an
    ACTIVE membership. The terminal links to `/auth/login?returnUrl=/provider/terminal`
    rather than growing a second login, which would be a second thing to keep secure.
  - **The worklist is scoped in the query, not in the caller.** Both the organization and the
    assigned branch ids constrain the `where`, so a membership cannot read another provider's
    bookings even if a branch id were guessed.
  - **A CHECKED_IN car is listed whatever its scheduled time.** The car is physically on the
    lot; one left overnight must still be completable in the morning. Scheduled arrivals use a
    window relative to now rather than a calendar day, so the list does not change meaning
    with the server's timezone.
  - **The worklist says whether a code is waiting, never what it is.** An integration test
    asserts the response body carries no code, hash, or anything derived from one.
  - **Never cached, at any layer** (`no-store, private`): a terminal is a shared screen in a
    public workshop, and one employee's worklist must not be served to the next person.
  - **Money formatting and parsing moved into `src/lib/money.ts`** as `formatMinorUnits` and
    `parseMajorToMinor`, tested there. They were the riskiest lines in the component: the
    amount paid is reconciled against cash, and a figure that does not parse is now refused
    with a visible message rather than sent as a guess.
  - The API answers in English; the terminal translates known outcomes by their stable error
    code and falls back to the server's prose for codes it has not been taught. A workshop in
    Cairo reads Arabic, and showing nothing would be worse than showing English.
- **Deliberately left alone:** the demo pages at `/provider/check-in` and `/provider/complete`.
  The showcase E2E suite drives them in both viewports, so removing them would delete working
  coverage of the demo narrative. The real terminal lives alongside them at its own path.
- **Test Strategy:** Integration tests against real PostgreSQL for the worklist's scoping,
  the overnight-car case, and the no-code-leakage guarantee; a mocked-API Playwright contract
  suite for the screen itself, including that 960.00 on screen leaves as 96000 piastres, that
  a malformed code never reaches the API, and that a lockout is explained in words a
  receptionist can act on. Registering the spec in `playwright.config.ts` was required — its
  `testMatch` is an allowlist, so an unregistered spec is silently never run.

#### PR 5D: Customer pass and confirmation code screen — **done**

- **Business Outcome:** The customer half of the handshake. PR 5C gave the workshop a screen
  that asks the customer to reveal a code, and PR 5B wrote the endpoint that issues one, but
  nothing called it: `/my-reservations` has been a demo mock since the showcase baseline. The
  terminal was asking for something the customer had no way to produce, so the loop could not
  be closed by two real people.
- **Schema Changes:** None. No new endpoints either — PR 4 and PR 5B already had both.
- **Surface:** `/reservations`, listing the customer's bookings with the arrival pass (real
  scannable QR plus the spoken fallback code) and, once checked in, the six-digit confirmation
  code with a countdown.
- **Decisions of record:**
  - **The branch is read live, not from the snapshot.** The snapshot freezes the commercial
    terms, which is what it is for; an address is not a commercial term, and someone standing
    outside should get a corrected street or phone rather than the one captured at booking.
    `reservationSelect` gained the branch, which is additive.
  - **The rotation warning is shown before the tap, not after.** Issuing a pass retires the
    previous one, so a second tap invalidates the code already on screen. The failure mode is
    a customer at the counter holding a pass the scanner has just stopped recognising.
  - **A reveal that returns nothing is reported as a replay**, not left as a blank card or a
    spinner. Each plaintext exists once, so a success carrying no code means this request
    replayed an earlier one.
  - **Expiry is not a failure, and "not yet read" is not expiry.** The countdown starts null
    for one frame; collapsing that into the expired branch would flash a warning under a code
    issued a second ago.
  - The QR reuses `generateQrMatrix`, rendered as SVG so it stays sharp for a scanner. No new
    dependency, and the matrix is derived rather than stored.
- **A bug the mobile run caught, worth recording as a pattern:** a failed reveal set an error
  and then called the list reload, which cleared it. The message survived only while the
  reload was slow, which is no guarantee. Loading now owns `loadError` and an action owns
  `error`, and a reveal that changes nothing no longer reloads at all. It passed on desktop
  and failed on mobile purely on timing — a reminder that one viewport passing is not the
  same as the behaviour being right.
- **Deliberately left alone:** `/my-reservations`, which the showcase E2E drives in both
  viewports, for the same reason the provider demo pages were left in PR 5C.
- **Test Strategy:** A mocked-API Playwright contract suite, 10 tests in each of two
  viewports: the signed-out redirect back to this page, the price and address a customer needs,
  the code and its countdown, expiry, the absence of the code before check-in, a real QR with
  more than fifty modules, the rotation warning, the replay admission, a closed visit, and the
  empty state.

#### PR 5E: Missed arrivals and no-show — **done**

- **Business Outcome:** A customer who never turns up can finally be recorded as such. Until
  this slice a booking nobody attended sat `CONFIRMED` for ever, its discount pass still
  scannable, and the slot was never accounted for.
- **Schema Changes:** `arrival_failure_reports` with `ArrivalFailureStatus`;
  `IMPLEMENTED_STATUSES` gains `NO_SHOW`; permissions `reservation:read` and
  `reservation:resolve`.
- **API Contracts:** `POST /api/v1/provider/arrival-failure` (workshop reports),
  `POST /api/v1/staff/reservations/:id/no-show` (operations decides),
  `GET /api/v1/staff/arrival-failures` (the operations queue).
- **The decision is deliberately split in two, and that is the feature.** Section 5 of this
  document forbids workshop staff marking a booking `no_show`, and the reason is an incentive:
  the workshop is the party that gains from the slot being freed and the customer carrying the
  blame. So the workshop _reports_ — a row in `arrival_failure_reports`, with the reservation
  untouched and its pass still live — and operations _decides_, but not before the scheduled
  window plus the customer's hour. An integration test asserts the provider session is refused
  by the operations endpoint outright, rather than merely steered away from it.
- **Decisions of record:**
  - **Two different gates, on purpose.** The workshop may report from the moment the window
    opens; operations cannot finalise until an hour past its close. A customer not there ten
    minutes early is not late, and an always-available button would turn the report into a way
    of dropping a booking the workshop no longer wants.
  - **The boundary favours the customer.** `isNoShowEligible` is exclusive, so at exactly one
    hour past the window the customer still has their grace. Pinned by a unit test to the
    millisecond.
  - **Dismissal is a first-class outcome**, not an afterthought. A customer who arrived late,
    or whom the workshop mistook for someone else, must have a way back; the booking stays
    `CONFIRMED` with a working pass. The report is kept rather than deleted, because a
    workshop whose reports are regularly dismissed is a pattern worth being able to see.
  - **The pass is revoked only on a confirmed no-show.** A pass that still opens a discount
    after a no-show is a discount given away for a visit that never happened; revoking it on a
    mere report would strand a customer who turns up inside their grace period.
  - **No money moves.** Tests assert zero accruals and zero completion records: nobody did any
    work, so there is nothing to charge for.
  - **`arrivalReportable` is computed server-side** with the same function the transaction
    uses, so the screen and the rule cannot disagree and the terminal needs no clock of its
    own. The React Compiler's ban on reading the clock during render pushed this the right
    way.
  - A database CHECK keeps a resolution whole: a decided report must carry both a time and an
    author, and a pending one neither.
- **Deliberately deferred, with reasons:**
  - **The automated background scheduler** the spec mentions as an alternative finaliser.
    There is no job runner in this codebase, and operations can decide today. Shipping a
    scheduler with nothing to run it would repeat the `outbox_events` mistake.
  - **"Penalty counted".** The lifecycle diagram marks `no_show` terminal with a penalty, but
    there is no customer-standing model, and _how many no-shows before what consequence_ is a
    policy decision for the owner rather than a technical one. The state now records the fact;
    counting it toward something is a separate feature that needs that decision first.
- **Test Strategy:** 8 unit tests on the pure grace logic, including both sides of the
  boundary; 16 integration tests against real PostgreSQL covering the report, the refusals
  (too early, duplicate, foreign provider, already arrived), the provider being refused the
  operations endpoint, operations refused during grace and allowed after, dismissal leaving
  the booking alive, double resolution, a decision with no report, the queue's `eligibleAt`,
  the button disappearing once filed, and command replay; plus 2 terminal UI tests.

#### PR 5F: Operations missed-arrival queue — **done**

- **Business Outcome:** PR 5E shipped the operations endpoint without a screen, so the only
  person who could finalise a no-show was someone able to issue an HTTP request by hand. The
  separation of duties was real in the code and unusable in practice. This is the screen.
- **Surfaces:** `/staff/ops/no-shows`, behind the existing ops navigation and the
  `reservation:read` permission.
- **Decisions of record:**
  - **403 is not 401.** A signed-in colleague without `reservation:read` is told why, on the
    page, rather than redirected to a login they are already past. The message says the
    restriction is deliberate, because an access control that looks like a bug gets reported
    as one.
  - **The confirm action is gated on the server's own `eligibleNow`**, and when it is false the
    screen shows when the grace period ends. A disabled button with no explanation reads as
    broken; the deadline turns it into a wait.
  - **Dismissal has no grace gate**, matching the transaction: clearing a mistaken report
    should never make a customer wait out an hour that exists to protect them.
  - **Confirming asks twice** and states both consequences — the booking ends, the pass is
    revoked — before the second press, not after.
  - **`expectedVersion` travels from the row the operator looked at**, so a decision made
    against a stale list is refused rather than applied to a changed booking. On refusal the
    list reloads, because showing the error alone would invite the same failed press.
  - **A failed load never renders as an empty queue.** "Nobody missed an appointment" is the
    most misleading thing this screen could say, so the two states are distinct.
- **Test Strategy:** 9 UI tests across both viewports (18 runs), covering the listing, the
  403 path, the grace gate, the confirmation copy, the version travelling with the decision,
  dismissal, refusal-and-reload, the empty queue, and a failed load.

#### PR 6A: Disputes and the compensating ledger — **done**

- **Business Outcome:** A visit that goes wrong can now be formally contested. Either party
  files an account of it; an operations supervisor opens the case and decides it; the financial
  consequence of that decision is recorded without any receivable being deleted or altered.
- **Schema Changes:** `dispute_complaints`, `dispute_cases`, `commission_adjustments`, plus the
  permissions `dispute:read` and `dispute:resolve`. **No `ReservationStatus` migration** — the
  enum has declared the dispute states since PR 1.
- **API Contracts:** `POST /api/v1/reservations/:id/complaints`,
  `POST /api/v1/provider/complaints`, `GET /api/v1/staff/disputes`,
  `POST /api/v1/staff/reservations/:id/dispute`, `.../dispute/resolve`, and
  `.../dispute/dismiss`, which closes pending complaints without a dispute.
- **Neither party may open a dispute, and that is the feature.** Both the customer and the
  workshop have money riding on the answer, so both may only _file_; operations opens and
  decides. The same reasoning kept `no_show` out of the workshop's hands in PR 5E, and the same
  test proves it here: the provider session is refused by both operations endpoints outright.
- **Decisions of record:**
  - **Both accounts are kept.** `dispute_complaints` is unique on
    `(reservationId, raisedByUserId)`, not on `reservationId`: the customer and the workshop may
    each file once. Folding them into one row would discard whichever arrived second — the
    account most likely to contradict the first.
  - **Operations cannot open a dispute nobody raised.** At least one `PENDING` complaint is
    required, or the console would be a way to move a booking with no account of what went
    wrong behind it.
  - **`RESOLVED_COMPLETED` accrues commission through the same function as `COMPLETED`.** The
    accrual writer was extracted to `src/lib/reservation/accrual.ts` first, because two places
    computing one bill is how a platform charges two different numbers for one job. Its
    completion record carries `amountPaidMinor = 0`: operations confirmed the service, nobody
    reported a figure, and inventing one would put a number nobody stated into the money tables.
  - **`RESOLVED_CANCELLED` charges nothing.** Nothing was owed, so nothing is reversed.
  - **A reversal is appended, never applied.** Where an accrual does exist, it is left exactly
    as it stands and a `REVERSAL` adjustment is written beside it. Amounts are stored positive
    with `kind` carrying the direction: a signed column invites a `SUM` that nets credits
    against debits and reports a plausible wrong number.
  - **Both outcomes close out the live credentials.** The completion code becomes `SUPERSEDED`,
    not `CONSUMED` — nobody entered it, and `CONSUMED` would put a mutual confirmation on record
    that never happened.
  - **`IMPLEMENTED_STATUSES` now covers every reachable state.** `DRAFT` and `EXPIRED` stay out
    deliberately: no transaction writes either, because the slot-hold step was never built and a
    reservation is born `CONFIRMED`.
- **The spec contradicts itself here, and the contradiction is resolved above.** Section 5's
  state machine allows `checked_in --> disputed` only, and `completed` is terminal — so a
  dispute precedes any accrual. But the same section's Outcome B describes reversing a
  receivable that, on that reading, cannot exist yet. The reversal path is built and tested
  anyway, by creating the accrual by hand in a test, because the invariant has to hold on the
  day the flow allows it and that is too late to find out.
- **The gap left open, which is the owner's to close.** The complaint that happens most — the
  customer drives away and the fault shows up next morning — has no path at all, because
  `COMPLETED` is terminal. Allowing `COMPLETED --> DISPUTED` is one line in `RESERVATION_FLOW`
  and would make the reversal path reachable, but it also means commission already billed can
  be clawed back. That is a commercial promise to workshops, not a technical choice.
- **Test Strategy:** 11 unit tests on the pure eligibility rules, one of which _derives_ the
  complainable states from `RESERVATION_FLOW` rather than restating them, so widening the
  lifecycle forces a decision here too; 18 integration tests against real PostgreSQL covering
  both parties complaining, the refusals, the workshop being refused both operations endpoints,
  opening without a complaint, both outcomes and their exact ledger consequences, the
  append-only reversal, double resolution, stale versions, replay, and the queue moving a
  complaint from one list to the other.

- **Screens, added later:** `/staff/ops/disputes` shows both accounts and the agreed terms together,
  for open cases as well as new complaints. Customers file from `/reservations` and workshops from
  `/provider/terminal`, only while the car is checked in. The customer is not identified to
  operations, and is never shown the workshop's account.

#### PR 6B: Settlement batches and provider statements — **done**

- **Business Outcome:** The platform can now invoice what it earns. Finance issues a workshop one
  statement per calendar month, records the money that arrives against it, and the workshop can
  see exactly what it is charged and what it still owes. Before this, an accrual was written at
  completion and then sat there for ever.
- **Schema Changes:** `settlement_batches`, `settlement_line_items`, `settlement_payments`, plus
  the permissions `settlement:generate` and `settlement:record_payment`. **No new
  `CommissionAccrualStatus` member** — "billed" is the existence of a line item.
- **API Contracts:** `POST` and `GET /api/v1/staff/settlements`,
  `GET /api/v1/staff/settlements/:id`, `POST /api/v1/staff/settlements/:id/payments`,
  `GET /api/v1/provider/statements`.
- **A calendar month is a timezone question, and this was the slice that had to answer it.**
  Every other window in the codebase is relative to `now` precisely so "today" never depends on
  where the server runs; `src/lib/provider/worklist.ts` says as much. A statement cannot dodge
  it: a job completed at 00:30 on 1 December in Cairo is 22:30 on 30 November in UTC.
  `src/lib/settlement/period.ts` resolves Cairo months to UTC instants, and its tests assert the
  adjacency property — each month's end is the next month's start — across four years, so both
  of Egypt's annual transitions are crossed repeatedly rather than sampled.
- **Decisions of record:**
  - **Two database constraints carry the integrity, not the code.** `settlement_batches` is
    unique on `(provider, year, month)`, and `settlement_line_items.reservationId` is unique
    across the whole table, so a job can appear on at most one statement ever. Both are asserted
    by writing the duplicate directly, bypassing the code path meant to prevent it.
  - **The paid total is re-summed from the payment rows on every payment**, never incremented. A
    counter that is applied twice or lost to a retry leaves a balance nobody can explain.
  - **An accrual becomes `SETTLED` when the money arrives, not when the invoice is issued.**
    Being billed is already recorded by the line item.
  - **A reversed job appears netted to zero rather than omitted.** A statement that silently
    drops a job the workshop remembers doing is a statement it will not trust. A month whose
    every job was reversed owes nothing and so is issued `SETTLED`: left `ISSUED` it could never
    be cleared, because any payment against a zero balance is an overpayment.
  - **Strict period selection, with the backlog surfaced.** A statement labelled November never
    contains October's work. The cost is that an ungenerated month leaves money uncollected, so
    generation returns `unbilledBeforePeriod` — accruals older than this period that are on no
    statement at all.
  - **Finance bills; operations decides disputes.** Neither role holds the other's permissions,
    and the separation is asserted from both directions.
- **Deliberately deferred:** the finance and statement screens (sized like PR 5F, and the reason
  PR 5F existed at all), CSV or PDF export, scheduled generation — there is still no job runner,
  and `unbilledBeforePeriod` is what stops a missed month going unnoticed — and credit limits
  with the "exposure healthy" badge the showcase screen promises, because no credit policy has
  been set and a limit with an invented number would start pausing real workshops on a figure
  nobody chose.

#### PR 6D: Credit carry-forward — **done**

- **Business Outcome:** A credit raised against a job after the statement that billed it had
  closed used to be given back by nothing and reported by nothing. The row in
  `commission_adjustments` was correct; no statement mentioned it and no screen showed it, so the
  workshop was simply short and had no way to find out. It is now carried onto the next
  statement, and shown as owed until it is.
- **How the hole existed:** `generateBatch` selects accruals `WHERE li.id IS NULL` and nets
  credits at that instant. A credit created after its accrual had a line item therefore matched
  nothing, and `settlement_line_items.reservationId` being unique table-wide meant it could never
  be billed again as a line either. PR 6A built the reversal path and PR 6B built the statement;
  each was right on its own, and the gap was between them.
- **Decisions of record:**
  - **A closed statement is never reopened.** It is a record, not a draft. The credit is given
    back on the next statement instead, which is how credit notes work anywhere.
  - **A credit is applied whole or not at all,** oldest first, up to what the period charges
    after its own reversals -- `settlement_batches_amounts_check` forbids a negative statement,
    and that constraint is what bounds the carry. Splitting a credit across two statements would
    leave one row partly accounted for, which a single batch pointer cannot express.
  - **Stopping, not stepping over.** Allocation halts at the first credit too large to fit rather
    than skipping it to apply a smaller one. A workshop reading two statements should see its
    credits returned in the order they arose.
  - **The stamp is the fix.** `settlementBatchId` and `creditedAt` on the adjustment record which
    statement accounted for a credit; both move together under a CHECK. The money fields stay
    immutable. Without this there was no way to ask whether a credit had ever been given back,
    which is why the loss was silent rather than merely wrong.
  - **Inline reversals are stamped too,** so "accounted for exactly once" is one uniform question
    over the table rather than two special cases. The inline netting subquery now filters
    `settlementBatchId IS NULL`, without which a carried credit would be netted a second time.
  - **Concurrency:** the stamping `updateMany` keeps `settlementBatchId: null` in its filter and
    refuses the batch if it does not claim every credit it counted, so two generations racing
    cannot both give back the same money.
  - **A waiting credit is disclosed, not hidden.** `pendingCreditMinor` appears on the workshop's
    own page and on the generation result. The defect was invisibility; visibility is the fix,
    and carrying is only the mechanism.
- **Deliberately not in this slice:** `COMPLETED --> DISPUTED` stays shut. This makes opening it
  safe; opening it is a commercial decision about clawing back commission already billed.
- **Test Strategy:** 9 unit tests on the pure allocator, including a conservation property --
  applied plus remaining equals the total owed, across many statement sizes -- so a credit cannot
  evaporate for any input; 4 integration tests against real PostgreSQL covering the carry, the
  oversized credit that waits visibly, the inline credit that must not also be carried, and the
  CHECK refusing a half-stamped row; 4 Playwright tests on the two new panels.

#### PR 6C: Verified reviews — **done**

- **Business Outcome:** A customer who actually completed a visit can review it, and a shopper
  comparing offers can see how often that branch honored its locked price and its agreed scope.
  This is the last of the 32 declared tables to be built.
- **Surfaces:** the review card on `/reservations` (the real customer surface, not the
  `/my-reservations` demo), the verified-review panel on the public offer detail, and
  `POST /api/v1/staff/reviews/[reviewId]/hide` for operations.
- **Decisions of record:**
  - **Structured facts are published; free text is not.** The offer page carries the rating
    average, the verified visit count, and the two honored counts. Comments are stored and shown
    to the author, the workshop and operations, but never published, because nobody is staffed
    to moderate them and a libellous sentence would sit public until somebody noticed. The
    tick-boxes need no moderation and are the stronger signal anyway: they are the two promises
    the platform actually makes.
  - **An average needs three reviews.** Below that the count shows without a mean. One bad visit
    should not define a workshop's page.
  - **One review per visit, final.** Enforced by a unique index, not only by the code that means
    to check. Operations can hide an abusive review, which conceals it and never rewrites it;
    the author still sees their own words and is told it is not public. All three hidden fields
    move together under a CHECK, so no moderation action exists without a recorded reason.
  - **Thirty days** from completion, inclusive at the boundary, taken from `CompletionRecord` --
    the only record of when the visit actually closed. A reviewable status with no completion
    record is refused rather than given a fresh window from the current clock.
  - **`COMPLETED` and `RESOLVED_COMPLETED` are reviewable.** A dispute resolved in the workshop's
    favour is still a visit that happened, and excluding it would silence exactly the customers
    with most to say. A unit test derives the list from `RESERVATION_FLOW` rather than restating
    it.
  - **Nobody reviews a workshop they work at, or used to.** Staff can book as a customer and close
    the visit themselves, so a completed visit alone does not prove an independent customer.
  - **Ownership is checked before anything else,** and a booking that does not exist is refused
    exactly as someone else's is, so an id cannot be probed for the existence of a stranger's
    booking.
  - **The aggregate is on the offer detail only,** computed live. A per-row figure on the
    discovery list would want a counter denormalised onto the branch, and a counter that can
    drift from the rows it counts is what PR 6B's payment total was written to avoid. Because
    the summary now runs on that path, a failure in it would 503 the whole offer page, so the
    real discovery E2E asserts the panel renders.
- **Still open:** no workshop reply to a review, and no review reminder -- there is still no job
  runner to send one.

#### PR 6B-UI: The screens for billing and statements — **done**

- **Business Outcome:** Finance can issue a workshop its monthly statement, read what every one
  of them owes, and record payments as they arrive. A workshop can see what it has been charged,
  job by job, and what it still owes. PR 6B shipped the whole billing transaction with no
  surface, so until this landed the only person who could invoice anyone was someone able to
  issue an HTTP request by hand.
- **Surfaces:** `/staff/finance/settlements` (`SettlementConsole`, finance and admin only, with
  a nav entry gated on the FINANCE department) and `/provider/statements`
  (`ProviderStatements`, read-only).
- **Decisions of record:**
  - **The workshop's view is read-only.** A workshop disputing a figure has the complaint route
    from PR 6A. Letting it edit a statement would make the ledger an argument rather than a
    record.
  - **A 403 is explained in place, never redirected.** A finance screen refusing an operations
    supervisor is the separation of duties working; bouncing them to a login page they are
    already past would hide that.
  - **The workshop directory is loaded separately from the statements.** One malformed branch
    row can fail `/api/v1/staff/providers` for everyone, and the statements are what finance came
    to read. A directory failure disables issuing and says so, and leaves the list intact.
  - **A mistyped payment amount is refused before it is sent**, because the figure is reconciled
    against money in a bank account.
  - **A refused payment keeps its reason and what was typed.** Reloading the statement after a
    refusal is necessary — the balance and version have moved — but the first implementation
    cleared the error on reload, so the refusal never appeared. Caught by its own E2E test;
    the same shape as the race fixed in PR 5D.
  - **A statement paid in full offers no payment form at all**, rather than a form that will
    always be refused.
- **Also in this change:** `minimatch` pinned to 11.0.31 via `overrides`. A new advisory
  (GHSA-p9q2-3w37-w9wr) landed against 11.0.0–11.0.24, reached only through
  `eslint-config-next` → `typescript-eslint`, so it is lint-time and dev-only. Unrelated to this
  work, but an unexplained delta in a security gate is how a real finding gets ignored later.
- **Coverage:** 17 Playwright tests across both viewports (34 runs), registered in **both** mocked
  projects — `testMatch` is an allowlist, and a spec missing from it is silently never run.

### PR 6: Commission Statements, Reconciliation & Support Console

- **Business Outcome:** Periodic merchant statement batch generation, commission collection tracking, customer dispute workflows, and verified reviews.
- **Schema Changes:** `dispute_cases`, `settlement_batches`, `settlement_line_items`, `verified_reviews`.
- **API Contracts:** `/api/v1/ops/settlements`, `/api/v1/provider/statements`, `/api/v1/customer/reviews`.
- **Test Strategy:** End-to-end tests from settlement batch creation through payment status update; review submission assertion requiring completed reservation.

---

## 13. Scope & Complete File Inventory Proposed for PR 1 (`db-foundation`)

When authorized to initiate PR 1, the following files will be introduced or modified:

### New Infrastructure Files:

1. `prisma.config.ts`: Modern Prisma 7 TypeScript configuration.
2. `prisma/schema.prisma`: Initial baseline schema configuring generator, PostgreSQL provider, and connection URLs.
3. `prisma/migrations/.gitkeep`: Preserves migrations directory in version control. The baseline schema in PR 1 is deliberately model-free (no synthetic dummy or healthcheck tables), so the first genuine domain SQL migrations arrive in PR 2.
4. `docker-compose.test.yml`: Ephemeral PostgreSQL 17 test container for local development (`npm run db:test:up`).
5. `src/lib/db.ts`: Robust Prisma client singleton with connection pooling limits.
6. `src/lib/env.ts`: Zod environment schema validating `DATABASE_URL` and `APP_DATA_BACKEND`.
7. `src/app/api/live/route.ts`: Sanitized liveness probe.
8. `src/app/api/ready/route.ts`: Sanitized readiness probe.
9. `src/test/integration/health.test.ts`: Integration test suite verifying liveness and readiness responses.
10. `docs/runbooks/database-migrations.md`: Operational runbook for running, deploying, and rolling back migrations.

### Modified Existing Files:

11. `package.json`: Adding Prisma 7 dependencies (`@prisma/client`, `prisma`) and migration scripts.
12. `package-lock.json`: Clean lockfile update with zero vulnerabilities.
13. `tsconfig.json`: Path mappings for generated Prisma client if needed.
14. `.github/workflows/ci.yml`: Integrating pinned PostgreSQL 17 (`postgres:17.11-alpine3.24`) as a native GitHub Actions service container and adding migration verification steps.
15. `.env.example`: Documenting PostgreSQL connection strings and `APP_DATA_BACKEND`.
16. `README.md`: Updating prerequisites and database setup instructions.

---

## 14. Decisions Requiring Explicit Owner or PM Approval

1. **OTP Messaging Vendor:** Selection of the primary Egyptian SMS/WhatsApp messaging vendor following the benchmark evaluation.
2. **Staff Identity Provider:** Approval of phone OTP + TOTP MFA for internal staff versus federated Google Workspace SSO.
3. **Formal Corporate Licensing:** Final approval of the source-available license notice by legal counsel.
4. **Primary Cloud Hosting Target:** Selection of the cloud provider based on the completed 9-point latency and compliance matrix.

---

## 15. Dependency Security Overrides

To ensure a zero-vulnerability security posture across production and development dependency trees (`npm audit --omit=dev` and `npm audit`), explicit overrides are configured in `package.json`:

0. **Currency of this list.** The overrides below were extended when every outstanding
   advisory was cleared: `mysql2` moved to `3.27.0`, and `cross-spawn` (`7.1.2`, critical
   command injection on Windows), `ws` (`8.23.4`) and `effect` (`3.22.6`) were added.
   `effect` is overridden rather than resolved by upgrading Prisma because the advisory's
   fixed version sits inside `@prisma/config`'s own major, while `prisma@8` is semver-major
   and outside `@better-auth/prisma-adapter`'s peer range. `braces` needs no exception any
   more: it resolves to the fixed `3.0.3`, and the expired temporary exception that used to
   cover it has been removed from the audit gate.

1. **`deepmerge-ts` (`8.0.2` overriding `^7.1.3`):**
   - **Vulnerability Remediated:** Prototype pollution vulnerability (GHSA-ggr8-5vv4-36mx / CVE-2024-51752).
   - **Upstream Origin:** Transitive dependency pulled via tooling / testing packages.
   - **Cross-Major Risk Assessment:** Upgraded across a major version boundary (`7.x` -> `8.x`). Full test suites (`test:unit`, `test:integration`, and Playwright E2E) verify compatibility without regressions or runtime breakages.

2. **`mysql2` (`3.24.4` overriding `^3.9.0`):**
   - **Vulnerability Remediated:** Remote Code Execution and prototype pollution vulnerabilities (GHSA-3f6p-5ww8-9rcr, GHSA-rgwj-5xj2-c3m3).
   - **Upstream Origin:** Transitive dependency from database tooling.
   - **Risk Assessment:** WaffarhaCars runtime and testing infrastructure targets PostgreSQL 17 exclusively; MySQL drivers are not utilized in application runtime paths. The override neutralizes security scanners and npm audit findings safely.
