# Bounded Cloud rollout

`hc-promote-release.yml` accepts optional `max_tenants` (positive integer) and `exclude_tenants` (comma-separated IDs) only for `rollout`. Pins, inactive tenants, other products and tenants already on the target remain excluded. Apply exclusions first, then select at most N eligible tenants in ID order. Skips consume slots; never replace them with extra tenants. Omitted cap retains the existing complete-rollout behavior.

A bounded run succeeds only after selected tenants finish or are explicitly skipped for pending configuration operations; deferred tenants do not make the run fail. Logs distinguish selected, excluded, deferred and batchRemaining, and record the selected tenants' previous versions. A successful run with skips is not completion of that stage. Retry from a fresh inventory. The existing concurrency (2), pacing, default rechecks, pin protection, rollback and fallback validation remain in force.

## Cost design

Entry: one manually dispatched workflow per stage. If T tenant metadata rows exist and N are selected, the existing metadata reads are approximately `(N + 3) × T` plus `(N + 2)` release-list reads and R2 schema reads cached per version. Each selected tenant has at most one update request and the existing fixed health probes; failure recovery is unchanged. This change adds no polling, retries, SQL, writes, background jobs or credentials. N bounds attempted updates, not D1 index creation cost within each tenant. At 100×/1000× inventory size, existing repeated inventory reads remain linear in T and N; the cap does not solve that pre-existing cost. D1 billed rows and Worker CPU remain unmeasured.

Tests cover strict input validation before requests, deterministic selection, exclusion before capping, resuming batches, pending-operation skips consuming slots, and rollback on failure. Existing pin, concurrency, pacing and recovery tests still run. `pnpm check:cost` remains required before PR.

Before promotion, verify background release following is disabled in the running control plane; workflow caps do not constrain a separate follower. Protect custom configurations and unknown actual versions with reviewed exclusion IDs and/or existing pins. Never change pins to make a batch pass.
