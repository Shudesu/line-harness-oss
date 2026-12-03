import { describe, expect, it } from 'vitest';
import { readFileSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { getLineAccountById } from '../src/line-accounts.js';
import { resolveSingleBroadcastClient } from '../../../apps/worker/src/services/broadcast-sender.js';
import type { LineClient } from '@line-crm/line-sdk';


const schema = readFileSync(new URL('../bootstrap.sql', import.meta.url), 'utf8');

describe('broadcast sender account reads', () => {
  it('reads at most one row per request at 1x/100x/1000x accounts', async () => {
    const queries: { sql: string; params: unknown[] }[] = [];
    const db = { prepare(sql: string) {
      let params: unknown[] = [];
      const first = async () => { queries.push({ sql, params }); return null; };
      return { first, bind(...values: unknown[]) { params = values; return this; } };
    } } as unknown as D1Database;
    const client = {} as LineClient;

    // Broadcast creation with an explicit sender.
    await getLineAccountById(db, 'account-5');
    expect(queries).toHaveLength(1);
    // Manual insight retrieval with a recorded sender, then without one.
    await expect(resolveSingleBroadcastClient(db, 'account-5', client, 'insight')).rejects.toThrow();
    expect(queries).toHaveLength(2);
    await resolveSingleBroadcastClient(db, null, client, 'insight');
    expect(queries).toHaveLength(3);

    const result = spawnSync('python3', [fileURLToPath(new URL('./helpers/broadcast-account-cost-probe.py', import.meta.url))], {
      input: JSON.stringify({ schema, queries }), encoding: 'utf8', timeout: 30000,
    });
    expect(result.error).toBeUndefined();
    expect(result.status, result.stderr).toBe(0);
    const report = JSON.parse(result.stdout);
    expect(report.scales.map((r: { scale: number }) => r.scale)).toEqual([1, 100, 1000]);
    console.info('broadcast-account-cost-report', JSON.stringify(report));
  });
});
