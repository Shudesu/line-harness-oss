import { expect, it } from 'vitest';
import { readFileSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import {
  claimFriendScenarioForDelivery,
  isScenarioDeliveryCurrent,
  releaseFriendScenarioClaim,
} from '../src/scenarios.js';

type Query = { sql: string; params: unknown[] };

it('keeps claim, pre-send recheck and release cost flat at 1x, 100x and 1000x', async () => {
  const queries: Query[] = [];
  const db = { prepare(sql: string) { return { bind(...params: unknown[]) {
    queries.push({ sql, params });
    return {
      async run() { return { success: true, meta: { changes: 1 } }; },
      async first() { return { id: 'target-scenario' }; },
    };
  } }; } } as unknown as D1Database;
  await claimFriendScenarioForDelivery(db, 'target', 0);
  const claim = { id: 'target', current_step_order: 0, token: 'token' };
  await isScenarioDeliveryCurrent(db, 'target-scenario', claim);
  await releaseFriendScenarioClaim(db, claim);
  // One statement per helper; added fan-out must be reviewed explicitly.
  expect(queries).toHaveLength(3);

  const result = spawnSync('python3', [fileURLToPath(new URL('./helpers/scenario-claim-cost-probe.py', import.meta.url))], {
    input: JSON.stringify({ schema: readFileSync(new URL('../bootstrap.sql', import.meta.url), 'utf8'), queries }),
    encoding: 'utf8', timeout: 120_000, maxBuffer: 2_000_000,
  });
  expect(result.error, result.stderr).toBeUndefined();
  expect(result.status, result.stderr).toBe(0);
  const report = JSON.parse(result.stdout);
  expect(report.growth.map((r: { scale: number }) => r.scale)).toEqual([1, 100, 1000]);
  const [base, ...grown] = report.growth.map((r: { vm_instructions: number[] }) => r.vm_instructions);
  for (const counts of grown) {
    counts.forEach((count: number, i: number) => expect(count).toBeLessThanOrEqual(base[i] * 1.5));
  }
  // The measurement must be able to see a bad query.
  expect(report.full_scan_control[2]).toBeGreaterThan(report.full_scan_control[0] * 50);
  console.info('scenario-claim-cost-report', JSON.stringify(report));
}, 130_000);
