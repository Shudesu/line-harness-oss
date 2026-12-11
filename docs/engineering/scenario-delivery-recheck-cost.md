# Scenario delivery: state recheck before send (cost design note)

Scope: the cron step delivery and the immediate first-step push. Template and
rules: [cloudflare-cost-review.md](cloudflare-cost-review.md).

- **Entry points / frequency:** the cron handles at most 40 attempts per run
  (`MAX_ATTEMPTS_PER_CRON`). The immediate path runs once per follow, tracked
  link or entry-route hit that reaches the send step.
- **Added work per operation:**
  - claim: same single `UPDATE`, plus one `scenarios` primary-key lookup;
  - before send: one new `SELECT` (one `scenarios` row and, when a claim is
    held, one `friend_scenarios` row, both by primary key);
  - only when that check fails: one `UPDATE` of one `friend_scenarios` row by
    primary key. It replaces no write on the successful path.
- **Upper bound:** for the cron, at most 40 extra `SELECT`s per run
  (57,600 per day at one run per minute). Rows examined per statement do not
  depend on how many scenarios or enrollments exist.
- **Retries:** no new retry loop. A stopped scenario is already excluded by the
  due query, so a released row is not reselected while the scenario stays
  stopped. If the pre-send read itself fails, the cron keeps the claim and the
  existing recovery sweep frees it after more than 5 minutes, so one enrollment
  is retried at most about once per 5 minutes and cannot be reselected on every
  tick. The immediate path releases the claim, as it does for other failures
  before a send, and the cron picks the row up.
- **Growth (100x / 1000x):** unrelated history, friends and tenants do not widen
  the primary-key lookups. Higher send frequency scales the `SELECT` count
  linearly.
- **Verification:** `packages/db/test/scenario-claim-cost.test.ts` (part of
  `pnpm check:cost`) captures the SQL of the real claim, recheck and release
  helpers and counts SQLite VM instructions with 100, 10,000 and 100,000
  synthetic enrollments (1x / 100x / 1000x), with a full-scan negative control.
  `scenario-stop.integration.test.ts` also asserts from `EXPLAIN QUERY PLAN` that
  every table access is a primary-key search. VM instructions are not D1 billed
  rows; D1 `rows_read` and Workers CPU time have not been measured.

The claim token is the `updated_at` value written by the claim, so no schema
change is needed. It stops a worker whose claim was recovered from sending or
releasing a newer claim. It does not cancel a request already sent to LINE, and
delivery remains at-least-once.
