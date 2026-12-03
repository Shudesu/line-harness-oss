# Scenario account guard: D1 cost note

Scope: enrollment and immediate delivery of scenarios that have a `line_account_id`.
Scenarios without one add no queries. All additions are reads; there are no new
writes, cron jobs, polling or retries.

| Entry point | Added reads per call | Read range |
| --- | --- | --- |
| `enrollFriendInScenario` | friend by primary key; only on an account mismatch, the friend's `user_id` and, when set, one linked lookup | one row each; then the rows sharing that person's `user_id` (`idx_friends_user_id`) |
| `pushImmediateFirstStep` | scenario account, friend, and the caller's channel (not for replies); the existing sender resolution | primary key / account registry |
| follow webhook with a scenario referral | scenario owner (plus its account row when the webhook matched none); only on a mismatch, the linked lookup | primary key; then one person's rows |
| OAuth callback with a scenario referral | scenario owner and the sender resolution (requested channel, friend's account, or default); the scenario account only when no sender row resolves, plus once per bound friend_add scenario in that case after a route is ignored | primary key / account registry |
| tag attachment from LIFF/OAuth | one channel lookup per attachment, however many scenarios match | account registry |
| manual enroll, only when enrollment returns nothing | the enrollment check once more, to report the reason | as above |
| `start_scenario` automation, only when enrollment returns nothing | scenario owner and the enrollment check | as above |

Calls scale with the number of matching scenarios per event, as enrollment
already does. Unrelated history and unrelated friends do not widen any range;
the linked lookup grows only with one person's own linked identities.
`packages/db/test/scenario-account-guard.test.ts` checks the query plan with 100
and 1000 unlinked friends after `ANALYZE` and runs in `pnpm check:cost`; the lookup names its index because the
planner would otherwise scan. D1 billed rows and Workers CPU were not measured.
