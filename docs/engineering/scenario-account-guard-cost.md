# Scenario account guard: D1 cost note

Scope: enrollment and immediate delivery of scenarios that have a `line_account_id`.
Scenarios without one add no queries. All additions are reads; there are no new
writes, cron jobs, polling or retries.

| Entry point | Added reads per call | Read range |
| --- | --- | --- |
| `enrollFriendInScenario` | friend by primary key; only on an account mismatch, one linked lookup | one row; then the rows sharing that person's `user_id` (`idx_friends_user_id`) |
| `pushImmediateFirstStep` | scenario account, friend, and the caller's channel (not for replies); the existing sender resolution | primary key / account registry |
| follow webhook / OAuth callback with a scenario referral | scenario owner; only on a mismatch, one linked lookup | primary key; then one person's rows |
| tag attachment from LIFF/OAuth | one channel lookup per attachment, however many scenarios match | account registry |
| `start_scenario` automation, only when enrollment returns nothing | scenario owner and the enrollment check | as above |

Calls scale with the number of matching scenarios per event, as enrollment
already does. Unrelated history and unrelated friends do not widen any range;
the linked lookup grows only with one person's own linked identities.
`packages/db/test/scenario-account-guard.test.ts` checks the query plan with 100
and 1000 unrelated friends on SQLite without planner statistics (no `ANALYZE`).
D1 billed rows and Workers CPU were not measured.
