# Handover notes

For the team taking this over. Everything here is either a decision somebody other than an
engineer has to make, or something that cost real time to learn and is invisible in the code.
The rest of `docs/` explains what the product is; this explains what will bite you.

---

## Start here

```bash
npm install
cp .env.example .env              # works as shipped; no edits needed for a first run
npm run db:test:up                # PostgreSQL 17 in Docker, data in tmpfs
npm run prisma:migrate:deploy
npm run seed:dev                  # a published offer you can find, book and complete
npm run dev
```

Use `.env`, not `.env.local`. Next.js reads both, but the Prisma CLI, `seed:dev` and
`staff:provision` read only `.env`.

`seed:dev` prints the offer, the branch, and which car fits it. The whole flow works through the
API: book, check in, complete, dispute, settle, review. Each step has a
screen: customers sign up at `/auth/login` and book from an offer, and operations handles
complaints at `/staff/ops/disputes`. Without the seed the
database is empty and every feature built after the showcase looks broken, which is the single
most misleading first hour this repository can give you.

`npm run staff:provision` makes a staff account you can sign in with. The accounts the seed
creates author its records and deliberately have no password.

Two runtime switches matter more than they look:

- **`APP_DATA_BACKEND`** — `demo` serves the showcase from fixtures with no database at all.
  `postgres` is the real application. Most of what is documented only exists under `postgres`.
- **`OFFER_PUBLICATION_ENABLED` + `OFFER_PUBLICATION_PILOT_CLUSTER`** — with either unset,
  discovery returns nothing and every customer surface reads as broken rather than gated.
  `.env.example` now turns both on for local development and says why. `seed:dev` refuses to run
  while they are off rather than building a world you cannot see. It also needs
  `OFFER_EVIDENCE_PACKET_REPOSITORY_READY`, without which no offer can be approved.

---

## Decisions that are not ours to make

These are open on purpose. Each is cheap now and expensive once there is data.

### 1. SMS vendor and sender ID

`src/lib/env.ts:273` rejects **all three** values of `OTP_SMS_PROVIDER` under the production
profile, so no production configuration can boot. That is deliberate: it fails loudly with an
actionable message instead of silently not sending one-time passwords.

The adapter is small — `SmsAdapter` in `src/lib/sms/types.ts` is `providerId` plus `send()`. The
long pole is commercial and regulatory: an Egyptian aggregator and an NTRA-registered sender ID,
which takes weeks of paperwork, not days of code. **Start that process before you need it.**

### 2. Evidence packet repository

`DisputeComplaint` carries a `description` and nothing else. The pattern for evidence already
exists on offer pricing — `evidencePacketId`, `evidenceType`, `evidenceDate`,
`evidenceInspected` — and `docs/13` records it as "a reference and human-attestation workflow
only… no file upload".

Copying that pattern to disputes is a small change. Accepting uploads is a different product with
storage, retention, malware scanning and personal-data obligations attached. Our recommendation
is references and attestations, and to decide deliberately rather than by drifting into uploads.

### 3. No-show penalty policy

There is no penalty or fee field anywhere in the schema — the count is zero, not hidden. A
no-show costs the customer nothing today. Whether it should is a commercial and legal question
(consumer protection, refunds, who absorbs a workshop's lost slot), and the honest answer is that
nobody should set that number before there is real no-show data. `docs/13:682` records the
deferral.

### 4. Should `COMPLETED → DISPUTED` be allowed?

**Read this one before you touch settlement.** An earlier note in `docs/13` claimed allowing it
was "one line in `RESERVATION_FLOW`". **That is now false**, and the correction matters:

`generate.ts` selects accruals with `AND li.id IS NULL` — only accruals never billed. A credit
raised _after_ its statement closed is therefore netted by no statement. PR 6D fixed exactly this
for credits (`carriedCreditMinor`, and `settlementBatchId` stamped on the adjustment), but the
lesson generalises: **any new money path must answer "what if this lands after the statement
closed?"** before it ships. The reconciliation guard in `generate.ts` is what caught it, and it
caught it by refusing a statement that was correct — so trust it, and when it fires, suspect your
arithmetic before you suspect the guard.

---

## Traps that cost real time

Each of these passed every local check and failed later. None is discoverable by reading the code.

### `prisma format` invents relations, and `prisma validate` blesses them

Running `prisma format` after adding a model with a `*UserId` field **silently added** a
`verifiedReviews VerifiedReview[]` relation on `User`, a matching `user User? @relation(...)`,
and a `userId` column that was never intended. `prisma validate` passed, because format had made
the schema self-consistent.

**A green `prisma validate` only proves the schema agrees with itself.** After any `prisma
format`, diff the schema and check the generated migration for columns you did not ask for.

### The Prisma schema is not the authority on this database's constraints

Several constraints — including composite foreign keys such as
`reservations_branchId_providerOrganizationId_fkey` and most CHECK constraints — exist **only in
raw SQL inside migrations**. They do not appear as relation fields, `@@unique`, or `@@index`.

This cost a CI cycle: the Prisma model was checked, no composite key was found, and a comment was
written asserting none existed. It did. **`grep` the migrations before concluding a constraint
does not exist.**

### Playwright `testMatch` is an allowlist

A new spec that matches no project is **silently never run** — green CI, zero coverage. Register
it in _both_ mocked projects in `playwright.config.ts` and confirm with `npx playwright test
--list`. The reliable check is the total: compare the passing count against `main` and verify the
delta equals your new tests times two viewports.

### `@db.Uuid` on every `*UserId` relation scalar

`User.id` is `uuid` in PostgreSQL but Prisma types it `String`. Omit `@db.Uuid` and every local
gate passes, then `migrate deploy` fails in CI with `42804 … incompatible types: text and uuid`.
A static guard now enforces this.

### Migration files and the Prisma stdout banner

`prisma migrate diff` writes its own banner to stdout. Redirect it into a `.sql` file and the
first line becomes SQL, failing with `42601 syntax error at or near "Loaded"`.
`src/test/unit/migration-sql-hygiene.test.ts` guards this, verified by reintroducing the defect.

### Other sharp edges

- **Rejections are returned, never thrown.** Throwing out of `prisma.$transaction` rolls back the
  very state the rejection just recorded — including attempt counters and lockouts.
- **`SUM()` over a `BigInt` column returns `numeric`**, which arrives as a string/Decimal, not a
  `bigint`. Mixing them throws `TypeError` at runtime, not compile time. Cast with `::bigint`.
- **`pg_advisory_xact_lock` returns `void`** and Prisma cannot deserialize it — use
  `$executeRaw`, never `$queryRaw`. Guarded by a unit test.
- **Better Auth schema drift**: the generator puts a blank line between a leading comment block
  and its declaration, so `auth:schema:check` reports drift. Put comments _inside_ the braces.
- **Running the full Playwright suite rewrites the committed screenshot baselines.** Run only
  your spec, and check `git status -- artifacts/` before committing. Seventeen stray PNGs reached
  one PR this way.
- **`staff-offers-real.spec.ts` has a latent ~5 s timing flake** (`offer-fitment-restore`). It has
  failed once with no related change and passed on re-run. If it fails alone and you touched
  nothing near it, re-run before investigating.
- **One malformed branch row disables the entire staff offers page** — `operatingHours: {}`
  normalises to `[]`, fails `.min(1)`, and 500s `/api/v1/staff/providers` for everyone.
- Integration tests **share one database within a file** and there is no truncation between
  tests. Order-dependent assertions about global state will bite you.

---

## What deliberately does not exist

Not oversights. Do not assume otherwise from the schema.

- **No job runner, therefore no notifications of any kind.** No email, no SMS, no push, no
  reminders. `outbox_events` exists and **nothing consumes it**.
- **No file uploads.** Evidence is references plus human attestation throughout.
- **No penalty or fee mechanics.** See decision 3.
- **No credit-note path.** `dispute/resolve.ts` is the only writer of commission adjustments.
- **Demo mock pages remain** at `/provider/check-in`, `/provider/complete`, `/my-reservations`
  and `/ops/approvals`. The real surfaces are at different paths; the mocks were left rather than
  deleted so the showcase keeps working. Do not mistake a mock for the feature.

---

## How local differs from CI

- `npm run verify` deliberately **excludes** integration tests, `auth:schema:check` and
  `audit:full:gate`. It is the no-Docker gate, not the full one. CI runs all of them.
- Integration tests need Docker (`npm run db:test:up`). Much of this codebase was written where
  Docker was unavailable, so **CI was the first place integration tests ever executed**. If you
  have Docker, you are strictly better off than the previous author was.
- Playwright needs `chromium_headless_shell`, or run `--headed`.
- A green tick is not proof your tests ran. Read the `✓ file.test.ts (N tests)` line, and compare
  Playwright totals against `main`.
