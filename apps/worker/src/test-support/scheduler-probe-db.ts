// テスト専用: スケジューラのアイドル判定の照会（scheduler-probe.ts）を本物の初期スキーマに当てる道具。
import { readFileSync } from 'node:fs';
import { URL } from 'node:url';
import { sqliteD1 } from './sqlite-d1.js';

// 本物の初期スキーマ（packages/db/bootstrap.sql）。列名・索引名の取り違えはここで落ちる。
const schema = readFileSync(new URL('../../../../packages/db/bootstrap.sql', import.meta.url), 'utf8');

export type ProbeDb = ReturnType<typeof sqliteD1>;

/** 本物の初期スキーマを入れた空の DB。閉じるのは呼び出し側（opened に積む）。 */
export function setupProbeDb(opened: ProbeDb[]): ProbeDb {
  const database = sqliteD1(); opened.push(database); database.sqlite.exec(schema);
  database.sqlite.pragma('foreign_keys = OFF');
  return database;
}

type Column = { name: string; type: string; pk: number; notnull: number; dflt_value: unknown };
const columnsCache = new WeakMap<ProbeDb, Map<string, Column[]>>();
function columns(s: ProbeDb, table: string): Column[] {
  let byTable = columnsCache.get(s);
  if (!byTable) { byTable = new Map(); columnsCache.set(s, byTable); }
  let cols = byTable.get(table);
  if (!cols) { cols = s.sqlite.pragma(`table_info(${table})`) as Column[]; byTable.set(table, cols); }
  return cols;
}

/** 必須列を許される値で埋めて1行入れる。 */
export function insertRow(s: ProbeDb, table: string, values: Record<string, unknown>): void {
  // CHECK 制約のある必須列は、許される値で埋める。
  const allowed: Record<string, unknown> = { message_type: 'text', trigger_type: 'manual', kind: 'day_before' };
  const cols = columns(s, table);
  const row = { ...values };
  for (const [k, v] of Object.entries(allowed)) {
    if (!(k in row) && cols.some((c) => c.name === k)) row[k] = v;
  }
  if (!('channel_id' in row) && table === 'line_accounts') row.channel_id = `ch-${String(values.id)}`;
  for (const c of cols) {
    if (!(c.name in row) && (c.pk || c.notnull) && c.dflt_value === null) row[c.name] = c.type === 'INTEGER' ? 0 : `fx-${c.name}`;
  }
  s.sqlite.prepare(`INSERT INTO ${table} (${Object.keys(row).join(',')}) VALUES (${Object.keys(row).map(() => '?').join(',')})`).run(...Object.values(row));
}

export type RecordedQuery = { sql: string; params: unknown[] };

/** 流れた照会（実物の SQL と bind）を順に記録する D1。 */
export function recordingDb(s: ProbeDb): { db: D1Database; queries: RecordedQuery[] } {
  const queries: RecordedQuery[] = [];
  const db = {
    prepare(sql: string) {
      const wrap = (params: unknown[]) => {
        const inner = params.length ? s.db.prepare(sql).bind(...params) : s.db.prepare(sql);
        const note = () => queries.push({ sql, params });
        return {
          bind: (...b: unknown[]) => wrap(b),
          // 成功した照会だけ記録する（表が無くて失敗した照会は本番でも読み取りにならない）。
          first: async <T>() => { const v = await inner.first<T>(); note(); return v; },
          all: async <T>() => { const v = await inner.all<T>(); note(); return v; },
        };
      };
      return wrap([]);
    },
  } as unknown as D1Database;
  return { db, queries };
}

/** 旧形式マイルの移行記録表（移行した環境にしか無い）。 */
export const CLAIMS_DDL = `CREATE TABLE _line_harness_legacy_mileage_claims (
  engagement_event_id TEXT PRIMARY KEY, migration_name TEXT NOT NULL,
  mileage_rule_id TEXT NOT NULL, rule_snapshot TEXT NOT NULL)`;
