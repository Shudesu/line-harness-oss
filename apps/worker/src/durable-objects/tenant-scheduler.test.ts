import { describe, expect, test, vi, beforeEach } from 'vitest';

const scheduledMock = vi.hoisted(() => vi.fn(async (_event: { cron: string; scheduledTime: number }, _env?: unknown, _ctx?: object) => undefined));
vi.mock('../scheduled.js', () => ({ scheduled: scheduledMock }));

// cloudflare:workers は vitest.config.ts の alias で test-support/cloudflare-workers-stub.ts
// に差し替えられている (Workers ランタイム外では実体を解決できないため)。

import {
  runSchedulerTick,
  ensureAlarmArmed,
  ensureSchedulerArmed,
  nudgeAlarm,
  isSixHourBoundary,
  SCHEDULER_TICK_INTERVAL_MS,
  SCHEDULER_INSTANCE_NAME,
  LAST_NUDGE_KEY,
  TenantScheduler,
  type AlarmStorage,
} from './tenant-scheduler.js';
import { noteStaysOnMinuteTicks } from './scheduler-wake.js';
import { setupProbeDb, type ProbeDb } from '../test-support/scheduler-probe-db.js';

/** getAlarm/setAlarm を最小実装したフェイクストレージ。呼び出し順序も記録する。 */
function fakeStorage(initialAlarm: number | null = null) {
  let alarm = initialAlarm;
  const calls: string[] = [];
  const kv = new Map<string, unknown>();
  const storage: AlarmStorage & {
    calls: string[]; alarm: () => number | null; kv: Map<string, unknown>;
    get<T>(key: string): Promise<T | undefined>; put(key: string, value: unknown): Promise<void>;
  } = {
    calls,
    kv,
    alarm: () => alarm,
    // DO の storage のキー値（最後の nudge 時刻の保存に使う）。calls には記録しない。
    async get<T>(key: string) { return kv.get(key) as T | undefined; },
    async put(key: string, value: unknown) { kv.set(key, value); },
    async getAlarm() {
      calls.push('getAlarm');
      return alarm;
    },
    async setAlarm(time) {
      calls.push('setAlarm');
      alarm = typeof time === 'number' ? time : time.getTime();
    },
  };
  return storage;
}

beforeEach(() => {
  scheduledMock.mockClear();
});

describe('runSchedulerTick — 何も無い環境は間隔をあける（費用対策）', () => {
  const now = new Date('2026-12-29T10:03:20Z');
  const nextMinute = Date.parse('2026-12-29T10:04:00Z');
  const later = Date.parse('2026-12-29T10:15:00Z');

  test('仕事のあとに照会し、何も無ければ起床を延ばす（先に次の分をアームしてから）', async () => {
    const storage = fakeStorage();
    const seen: Array<number | null> = [];
    const runJobs = vi.fn(async () => { seen.push(storage.alarm()); });
    await runSchedulerTick(storage, runJobs, now, { plan: async () => later, stillQuiet: () => true });
    expect(seen).toEqual([nextMinute]); // 仕事中は毎分のアラームが生きている
    expect(storage.alarm()).toBe(later);
  });

  test('照会が失敗したら毎分のまま', async () => {
    const storage = fakeStorage();
    const err = vi.spyOn(console, 'error').mockImplementation(() => {});
    await runSchedulerTick(storage, vi.fn(async () => {}), now, { plan: async () => { throw new Error('d1'); }, stillQuiet: () => true });
    expect(storage.alarm()).toBe(nextMinute);
    err.mockRestore();
  });

  test('tick の途中で書き込み（nudge）があったら延ばさない', async () => {
    const storage = fakeStorage();
    await runSchedulerTick(storage, vi.fn(async () => {}), now, { plan: async () => later, stillQuiet: () => false });
    expect(storage.alarm()).toBe(nextMinute);
  });

  test('stillQuiet が非同期でも結果を待って判定する', async () => {
    const quiet = fakeStorage();
    await runSchedulerTick(quiet, vi.fn(async () => {}), now, { plan: async () => later, stillQuiet: async () => true });
    expect(quiet.alarm()).toBe(later);
    const busy = fakeStorage();
    await runSchedulerTick(busy, vi.fn(async () => {}), now, { plan: async () => later, stillQuiet: async () => false });
    expect(busy.alarm()).toBe(nextMinute);
  });

  test('照会結果が次の分以前・null なら毎分のまま（早める方向には動かさない）', async () => {
    for (const planned of [null, nextMinute, nextMinute - 60_000]) {
      const storage = fakeStorage();
      await runSchedulerTick(storage, vi.fn(async () => {}), now, { plan: async () => planned, stillQuiet: () => true });
      expect(storage.alarm()).toBe(nextMinute);
    }
  });

  test('仕事が例外を投げても照会と延長は行う（次の分は先にアーム済み）', async () => {
    const storage = fakeStorage();
    const err = vi.spyOn(console, 'error').mockImplementation(() => {});
    await runSchedulerTick(storage, vi.fn(async () => { throw new Error('job'); }), now, { plan: async () => later, stillQuiet: () => true });
    expect(storage.alarm()).toBe(later);
    err.mockRestore();
  });
});

describe('nudgeAlarm — 書き込みのあと次の分には起きる', () => {
  const now = new Date('2026-12-29T10:03:20Z');
  const nextMinute = Date.parse('2026-12-29T10:04:00Z');
  test('延びたアラームを次の分へ引き戻す', async () => {
    const storage = fakeStorage(Date.parse('2026-12-29T10:15:00Z'));
    expect(await nudgeAlarm(storage, now)).toBe(true);
    expect(storage.alarm()).toBe(nextMinute);
  });
  test('アラームが無ければ張る', async () => {
    const storage = fakeStorage(null);
    expect(await nudgeAlarm(storage, now)).toBe(true);
    expect(storage.alarm()).toBe(nextMinute);
  });
  test('既に次の分以内なら getAlarm だけ（書き込みなし）', async () => {
    const storage = fakeStorage(nextMinute);
    expect(await nudgeAlarm(storage, now)).toBe(false);
    expect(storage.calls).toEqual(['getAlarm']);
  });
});

describe('isSixHourBoundary', () => {
  test('UTC 0/6/12/18時ちょうどは境界', () => {
    expect(isSixHourBoundary(new Date('2026-08-23T00:00:00Z'))).toBe(true);
    expect(isSixHourBoundary(new Date('2026-08-23T06:00:00Z'))).toBe(true);
    expect(isSixHourBoundary(new Date('2026-08-23T12:00:00Z'))).toBe(true);
    expect(isSixHourBoundary(new Date('2026-08-23T18:00:00Z'))).toBe(true);
  });

  test('分がゼロでない、または6時間の倍数でない時刻は境界ではない', () => {
    expect(isSixHourBoundary(new Date('2026-08-23T00:01:00Z'))).toBe(false);
    expect(isSixHourBoundary(new Date('2026-08-23T03:00:00Z'))).toBe(false);
    expect(isSixHourBoundary(new Date('2026-08-23T07:00:00Z'))).toBe(false);
  });
});

describe('runSchedulerTick — 再アーム順序', () => {
  test('次のアラームを work より先にセットする', async () => {
    const storage = fakeStorage();
    const order: string[] = [];
    const runJobs = vi.fn(async () => {
      order.push('runJobs');
    });
    // storage.setAlarm 呼び出しも同じ order 配列に積む
    const originalSetAlarm = storage.setAlarm.bind(storage);
    storage.setAlarm = async (t) => {
      order.push('setAlarm');
      await originalSetAlarm(t);
    };

    const now = new Date('2026-08-23T10:30:00Z');
    await runSchedulerTick(storage, runJobs, now);

    expect(order).toEqual(['setAlarm', 'runJobs']);
    expect(storage.alarm()).toBe(now.getTime() + SCHEDULER_TICK_INTERVAL_MS);
  });

  test('通常 tick では分足 cron イベントで1回だけ runJobs を呼ぶ', async () => {
    const storage = fakeStorage();
    const runJobs = vi.fn(async () => {});
    const now = new Date('2026-08-23T10:31:00Z'); // 6時間境界ではない

    await runSchedulerTick(storage, runJobs, now);

    expect(runJobs).toHaveBeenCalledTimes(1);
    expect(runJobs).toHaveBeenCalledWith({ cron: '* * * * *', scheduledTime: now.getTime() });
  });

  test('6時間境界では分足・6時間足の両方のイベントで2回呼ぶ（Cron Trigger の実際の挙動を再現）', async () => {
    const storage = fakeStorage();
    const runJobs = vi.fn(async () => {});
    const now = new Date('2026-08-23T12:00:00Z'); // 6時間境界

    await runSchedulerTick(storage, runJobs, now);

    expect(runJobs).toHaveBeenCalledTimes(2);
    expect(runJobs).toHaveBeenNthCalledWith(1, { cron: '* * * * *', scheduledTime: now.getTime() });
    expect(runJobs).toHaveBeenNthCalledWith(2, { cron: '0 */6 * * *', scheduledTime: now.getTime() });
  });
});

describe('runSchedulerTick — work が例外を投げてもチェーンは生きる', () => {
  test('runJobs が throw しても runSchedulerTick 自体は reject せず、次のアラームは既にセット済みのまま残る', async () => {
    const storage = fakeStorage();
    const now = new Date('2026-08-23T10:32:00Z');
    const runJobs = vi.fn(async () => {
      throw new Error('boom');
    });
    const consoleError = vi.spyOn(console, 'error').mockImplementation(() => {});

    await expect(runSchedulerTick(storage, runJobs, now)).resolves.toBeUndefined();

    // 例外を投げた work の前にセットされた次アラームが消えていないこと。
    expect(storage.alarm()).toBe(now.getTime() + SCHEDULER_TICK_INTERVAL_MS);
    expect(consoleError).toHaveBeenCalled();
    consoleError.mockRestore();
  });

  test('6時間境界 1本目 (分足) が throw しても 2本目 (6時間足) は呼ばれない — ただし次アラームは既に生きている', async () => {
    // scheduled() 内部は個々のジョブを try/catch しているが、runJobs 自体が
    // 想定外の例外を投げるケース (例: D1 接続不可) をここでは検証する。
    // 重要なのは「チェーンが死なない」ことであって、この tick 内で2本目まで
    // 必ず走ることではない — 次 tick で再試行される。
    const storage = fakeStorage();
    const now = new Date('2026-08-23T18:00:00Z'); // 6時間境界
    const runJobs = vi.fn(async () => {
      throw new Error('boom');
    });
    const consoleError = vi.spyOn(console, 'error').mockImplementation(() => {});

    await runSchedulerTick(storage, runJobs, now);

    expect(runJobs).toHaveBeenCalledTimes(1);
    expect(storage.alarm()).toBe(now.getTime() + SCHEDULER_TICK_INTERVAL_MS);
    consoleError.mockRestore();
  });
});

describe('ensureAlarmArmed — 自己修復', () => {
  test('アラーム未設定なら再アームし true を返す', async () => {
    const storage = fakeStorage(null);
    const now = new Date('2026-08-23T10:33:00Z');

    const armed = await ensureAlarmArmed(storage, now);

    expect(armed).toBe(true);
    expect(storage.alarm()).toBe(now.getTime() + SCHEDULER_TICK_INTERVAL_MS);
  });

  test('アラームが既に設定済みなら何もせず false を返す', async () => {
    const existing = 1_700_000_000_000;
    const storage = fakeStorage(existing);

    const armed = await ensureAlarmArmed(storage);

    expect(armed).toBe(false);
    expect(storage.alarm()).toBe(existing); // 変更されていない
    expect(storage.calls).toEqual(['getAlarm']); // setAlarm は呼ばれていない
  });
});

describe('ensureSchedulerArmed — webhook から叩かれる薄いラッパー', () => {
  function fakeNamespace(stub: { nudge: ReturnType<typeof vi.fn> }) {
    const idFromNameCalls: string[] = [];
    return {
      idFromName: vi.fn((name: string) => {
        idFromNameCalls.push(name);
        return { name } as unknown as DurableObjectId;
      }),
      get: vi.fn(() => stub),
      idFromNameCalls,
    };
  }

  test('TENANT_SCHEDULER バインディングが無ければ何もせず解決する', async () => {
    await expect(ensureSchedulerArmed({})).resolves.toBeUndefined();
  });

  test('固定名でインスタンスを解決し nudge() を呼ぶ', async () => {
    const stub = { nudge: vi.fn(async () => {}) };
    const ns = fakeNamespace(stub);

    await ensureSchedulerArmed({ TENANT_SCHEDULER: ns as never });

    expect(ns.idFromNameCalls).toEqual([SCHEDULER_INSTANCE_NAME]);
    expect(stub.nudge).toHaveBeenCalledTimes(1);
  });

  test('DO 呼び出しが失敗しても例外を外に投げない（webhook 応答を止めない）', async () => {
    const stub = { nudge: vi.fn(async () => { throw new Error("do unavailable"); }) };
    const ns = fakeNamespace(stub);
    const consoleError = vi.spyOn(console, 'error').mockImplementation(() => {});

    await expect(ensureSchedulerArmed({ TENANT_SCHEDULER: ns as never })).resolves.toBeUndefined();

    expect(consoleError).toHaveBeenCalled();
    consoleError.mockRestore();
  });
});

describe('TenantScheduler クラス — DO ランタイムへの配線', () => {
  function fakeCtx(storage: AlarmStorage) {
    let resolveReady: () => void;
    const ready = new Promise<void>((res) => {
      resolveReady = res;
    });
    return {
      storage,
      waitUntil: vi.fn(),
      async blockConcurrencyWhile<T>(cb: () => Promise<T>): Promise<T> {
        const result = await cb();
        resolveReady();
        return result;
      },
      ready,
    };
  }

  test('コンストラクタで初回アクセス時に自己修復する', async () => {
    const storage = fakeStorage(null);
    const ctx = fakeCtx(storage);
    // eslint-disable-next-line @typescript-eslint/no-unused-vars
    const scheduler = new TenantScheduler(ctx as never, {} as never);
    await ctx.ready;

    expect(storage.alarm()).not.toBeNull();
  });

  // alarm() は now を引数に取らず runSchedulerTick の既定値 (new Date()) を使うため、
  // 実時刻のまま走らせると UTC 0/6/12/18 時ちょうどに CI が回ったときだけ
  // isSixHourBoundary() が真になり scheduled() が 2 回呼ばれて落ちる。
  // Date だけを固定して分岐を決め打ちする (タイマーは実物のまま = await を壊さない)。
  function withFixedNow<T>(iso: string, run: () => Promise<T>): Promise<T> {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(new Date(iso));
    return run().finally(() => {
      vi.useRealTimers();
    });
  }

  test('alarm() は次アラームを先にセットしてから既存の scheduled() を呼ぶ', async () => {
    // 6時間境界ではない時刻に固定する (境界の挙動は次のテストで確認する)。
    await withFixedNow('2026-08-23T10:30:00Z', async () => {
      const storage = fakeStorage(1_700_000_000_000); // コンストラクタの自己修復をスキップさせる
      const ctx = fakeCtx(storage);
      const env = { DB: {} } as never;
      const scheduler = new TenantScheduler(ctx as never, env);
      await ctx.ready;

      const beforeAlarm = storage.alarm();
      await scheduler.alarm();

      expect(storage.alarm()).not.toBe(beforeAlarm); // 再アームされている
      expect(scheduledMock).toHaveBeenCalledTimes(1);
      const [eventArg, envArg] = scheduledMock.mock.calls[0] as unknown as [
        { cron: string },
        unknown,
      ];
      expect(eventArg.cron).toBe('* * * * *');
      expect(envArg).toBe(env);
    });
  });

  test('alarm() は6時間境界では分足と6h足の2イベントで scheduled() を呼ぶ', async () => {
    // Cloudflare Cron Triggers が両パターンにマッチする分の挙動 (トリガーごとに1回) の再現。
    await withFixedNow('2026-08-23T12:00:00Z', async () => {
      const storage = fakeStorage(1_700_000_000_000);
      const ctx = fakeCtx(storage);
      const env = { DB: {} } as never;
      const scheduler = new TenantScheduler(ctx as never, env);
      await ctx.ready;

      await scheduler.alarm();

      expect(scheduledMock).toHaveBeenCalledTimes(2);
      const crons = scheduledMock.mock.calls.map(
        (call) => (call as unknown as [{ cron: string }])[0].cron,
      );
      expect(crons).toEqual(['* * * * *', '0 */6 * * *']);
    });
  });

  test('alarm(): 照会で何も無ければ15分境界へ延ばし、tick 中の nudge があれば延ばさない', async () => {
    await withFixedNow('2026-12-29T10:03:20Z', async () => {
      // 空の D1: どの照会も「何も無い」を返す最小のフェイク。
      const db = { prepare: () => ({ bind: () => ({ first: async () => null, all: async () => ({ results: [] }) }), all: async () => ({ results: [] }), first: async () => null }) };
      const storage = fakeStorage(1_700_000_000_000);
      const ctx = fakeCtx(storage);
      const scheduler = new TenantScheduler(ctx as never, { DB: db } as never);
      await ctx.ready;
      await scheduler.alarm();
      expect(storage.alarm()).toBe(Date.parse('2026-12-29T10:15:00Z'));

      await scheduler.nudge();
      expect(storage.alarm()).toBe(Date.parse('2026-12-29T10:04:00Z'));
    });
    // tick の途中の nudge（猶予が切れた後の時刻で、tick 中の判定だけを確かめる）。
    await withFixedNow('2026-12-29T11:03:20Z', async () => {
      const db = { prepare: () => ({ bind: () => ({ first: async () => null, all: async () => ({ results: [] }) }), all: async () => ({ results: [] }), first: async () => null }) };
      const storage = fakeStorage(1_700_000_000_000);
      const ctx = fakeCtx(storage);
      const scheduler = new TenantScheduler(ctx as never, { DB: db } as never);
      await ctx.ready;
      scheduledMock.mockImplementationOnce(async () => { await scheduler.nudge(); });
      await scheduler.alarm();
      expect(storage.alarm()).toBe(Date.parse('2026-12-29T11:04:00Z'));
    });
  });

  test('alarm(): ジョブが「毎分のまま」（ウェビナー追客が有効）と伝えたら照会を1本も流さない。合図は次の tick に残らない', async () => {
    await withFixedNow('2026-12-29T10:03:20Z', async () => {
      const prepare = vi.fn(() => ({ bind: () => ({ first: async () => null, all: async () => ({ results: [] }) }), all: async () => ({ results: [] }), first: async () => null }));
      const storage = fakeStorage(1_700_000_000_000);
      const ctx = fakeCtx(storage);
      const scheduler = new TenantScheduler(ctx as never, { DB: { prepare } } as never);
      await ctx.ready;
      // scheduled() の中の追客ジョブが、有効な設定を読んだときに出す合図（scheduled.ts の onActive）。
      scheduledMock.mockImplementationOnce(async (_e, _env, c) => {
        noteStaysOnMinuteTicks(c as object, 'webinar-followups');
        return undefined;
      });
      await scheduler.alarm();
      expect(storage.alarm()).toBe(Date.parse('2026-12-29T10:04:00Z'));
      expect(prepare).not.toHaveBeenCalled();

      // 次の tick で合図が無ければ（設定が止まった等）照会して眠る。
      vi.setSystemTime(new Date('2026-12-29T10:04:00Z'));
      await scheduler.alarm();
      expect(prepare).toHaveBeenCalled();
      expect(storage.alarm()).toBe(Date.parse('2026-12-29T10:15:00Z'));
    });
  });

  describe('alarm(): nudge の直後は、裏の書き込みが終わる前の「空」を信じて眠らない', () => {
    const emptyDb = { prepare: () => ({ bind: () => ({ first: async () => null, all: async () => ({ results: [] }) }), all: async () => ({ results: [] }), first: async () => null }) };
    const at = (iso: string) => vi.setSystemTime(new Date(iso));

    test('nudge → 次の分の tick（登録はまだ D1 に無い）→ 延ばさない。猶予（2分）を過ぎてから延ばす', async () => {
      await withFixedNow('2026-12-29T10:03:20Z', async () => {
        const storage = fakeStorage(Date.parse('2026-12-29T10:15:00Z'));
        const ctx = fakeCtx(storage);
        const scheduler = new TenantScheduler(ctx as never, { DB: emptyDb } as never);
        await ctx.ready;
        await scheduler.nudge(); // 例: /t/ のクリック。シナリオ登録は waitUntil でこのあと書かれる
        expect(storage.alarm()).toBe(Date.parse('2026-12-29T10:04:00Z'));

        at('2026-12-29T10:04:00Z');
        await scheduler.alarm(); // 照会は「空」だが、猶予内なので毎分のまま
        expect(storage.alarm()).toBe(Date.parse('2026-12-29T10:05:00Z'));

        at('2026-12-29T10:05:00Z');
        await scheduler.alarm(); // nudge から100秒。まだ猶予内
        expect(storage.alarm()).toBe(Date.parse('2026-12-29T10:06:00Z'));

        at('2026-12-29T10:06:00Z');
        await scheduler.alarm(); // 160秒。猶予を過ぎたので、本当に空なら延ばす
        expect(storage.alarm()).toBe(Date.parse('2026-12-29T10:15:00Z'));
      });
    });

    test('書き込みが続く間は照会を1本も流さない（延ばせない tick に読み取りを足さない）。止んだら照会して延ばす', async () => {
      await withFixedNow('2026-12-29T10:03:20Z', async () => {
        const prepare = vi.fn(emptyDb.prepare);
        const storage = fakeStorage(Date.parse('2026-12-29T10:04:00Z'));
        const ctx = fakeCtx(storage);
        const scheduler = new TenantScheduler(ctx as never, { DB: { prepare } } as never);
        await ctx.ready;
        // 例: 視聴の生存通知。毎分1回以上 nudge が来続ける。
        for (let m = 4; m <= 13; m++) {
          await scheduler.nudge();
          at(`2026-12-29T10:${String(m).padStart(2, '0')}:00Z`);
          await scheduler.alarm();
          expect(storage.alarm()).toBe(Date.parse(`2026-12-29T10:${String(m + 1).padStart(2, '0')}:00Z`));
        }
        expect(prepare).not.toHaveBeenCalled();

        // 最後の nudge は 10:12:00。猶予（2分＋保存の間引き30秒）を過ぎた tick で初めて照会し、空なら延ばす。
        at('2026-12-29T10:15:00Z');
        await scheduler.alarm();
        expect(prepare).toHaveBeenCalled();
        expect(storage.alarm()).toBe(Date.parse('2026-12-29T10:30:00Z'));
      });
    });

    test('照会の途中で nudge が来たら、空でも延ばさない', async () => {
      await withFixedNow('2026-12-29T10:04:00Z', async () => {
        const storage = fakeStorage(Date.parse('2026-12-29T10:05:00Z'));
        const ctx = fakeCtx(storage);
        let nudged = false;
        const prepare = vi.fn(() => {
          if (!nudged) { nudged = true; void scheduler.nudge(); }
          return emptyDb.prepare();
        });
        const scheduler: TenantScheduler = new TenantScheduler(ctx as never, { DB: { prepare } } as never);
        await ctx.ready;
        await scheduler.alarm();
        expect(prepare).toHaveBeenCalled();
        expect(storage.alarm()).toBe(Date.parse('2026-12-29T10:05:00Z'));
      });
    });

    test('DO が退避されてメモリが消えても、storage の nudge 時刻で猶予を守る', async () => {
      await withFixedNow('2026-12-29T10:03:20Z', async () => {
        const storage = fakeStorage(Date.parse('2026-12-29T10:15:00Z'));
        const first = new TenantScheduler(fakeCtx(storage) as never, { DB: emptyDb } as never);
        await first.nudge();
        expect(storage.kv.get(LAST_NUDGE_KEY)).toBe(Date.parse('2026-12-29T10:03:20Z'));

        at('2026-12-29T10:04:00Z');
        const ctx = fakeCtx(storage);
        const revived = new TenantScheduler(ctx as never, { DB: emptyDb } as never);
        await ctx.ready;
        await revived.alarm();
        expect(storage.alarm()).toBe(Date.parse('2026-12-29T10:05:00Z'));
      });
    });

    test('退避前の最後の nudge が保存されていなくても（30秒の間引き）、そこから2分は延ばさない', async () => {
      await withFixedNow('2026-12-29T10:03:00Z', async () => {
        const storage = fakeStorage(Date.parse('2026-12-29T10:15:00Z'));
        const first = new TenantScheduler(fakeCtx(storage) as never, { DB: emptyDb } as never);
        await first.nudge(); // 10:03:00 を保存
        at('2026-12-29T10:03:29Z');
        await first.nudge(); // 間引きで保存されない（本当の最後の nudge）
        expect(storage.kv.get(LAST_NUDGE_KEY)).toBe(Date.parse('2026-12-29T10:03:00Z'));

        // 退避 → 10:05:00 の tick。保存値から120秒だが、最後の nudge からは91秒しかたっていない。
        at('2026-12-29T10:05:00Z');
        const ctx = fakeCtx(storage);
        const revived = new TenantScheduler(ctx as never, { DB: emptyDb } as never);
        await ctx.ready;
        await revived.alarm();
        expect(storage.alarm()).toBe(Date.parse('2026-12-29T10:06:00Z'));

        // 保存値＋30秒から2分を過ぎたら、本当に空なら延ばす。
        at('2026-12-29T10:06:00Z');
        await revived.alarm();
        expect(storage.alarm()).toBe(Date.parse('2026-12-29T10:15:00Z'));
      });
    });

    test('nudge 時刻の storage への書き込みは30秒に1回まで（webhook ごとに書かない）', async () => {
      await withFixedNow('2026-12-29T10:03:00Z', async () => {
        const storage = fakeStorage(Date.parse('2026-12-29T10:04:00Z'));
        const put = vi.spyOn(storage, 'put');
        const scheduler = new TenantScheduler(fakeCtx(storage) as never, { DB: emptyDb } as never);
        await scheduler.nudge();
        at('2026-12-29T10:03:10Z'); await scheduler.nudge();
        at('2026-12-29T10:03:29Z'); await scheduler.nudge();
        expect(put).toHaveBeenCalledTimes(1);
        at('2026-12-29T10:03:30Z'); await scheduler.nudge();
        expect(put).toHaveBeenCalledTimes(2);
        expect(storage.kv.get(LAST_NUDGE_KEY)).toBe(Date.parse('2026-12-29T10:03:30Z'));
      });
    });
  });

  test('alarm(): SCHEDULER_IDLE_MAX_MINUTES=0 なら照会せず毎分（従来どおり）', async () => {
    await withFixedNow('2026-12-29T10:03:20Z', async () => {
      const prepare = vi.fn();
      const storage = fakeStorage(1_700_000_000_000);
      const ctx = fakeCtx(storage);
      const scheduler = new TenantScheduler(ctx as never, { DB: { prepare }, SCHEDULER_IDLE_MAX_MINUTES: '0' } as never);
      await ctx.ready;
      await scheduler.alarm();
      expect(prepare).not.toHaveBeenCalled();
      expect(storage.alarm()).toBe(Date.parse('2026-12-29T10:04:00Z'));
    });
  });

  // DB の「眠らない」スイッチ。本物の初期スキーマに、運用側が流すのと同じ SQL で印を入れる。
  test('alarm(): DB に「毎分」の印を入れると次の起床から毎分に戻り、消すとまた眠る。環境変数が毎分なら印に関係なく毎分', async () => {
    const opened: ProbeDb[] = [];
    try {
      const s = setupProbeDb(opened);
      const alarmAt = async (iso: string, env: Record<string, unknown> = {}) => withFixedNow(iso, async () => {
        const storage = fakeStorage(1_700_000_000_000);
        const ctx = fakeCtx(storage);
        const scheduler = new TenantScheduler(ctx as never, { DB: s.db, ...env } as never);
        await ctx.ready;
        await scheduler.alarm();
        return storage.alarm();
      });
      expect(await alarmAt('2026-12-29T10:03:20Z')).toBe(Date.parse('2026-12-29T10:15:00Z'));
      s.sqlite.exec(`INSERT INTO account_settings (id, line_account_id, key, value)
        VALUES ('global:scheduler_idle_max_minutes', '__global__', 'scheduler_idle_max_minutes', '0')
        ON CONFLICT(line_account_id, key) DO UPDATE SET value = excluded.value`);
      expect(await alarmAt('2026-12-29T10:15:02Z')).toBe(Date.parse('2026-12-29T10:16:00Z'));
      s.sqlite.exec(`UPDATE account_settings SET value = '5' WHERE line_account_id = '__global__' AND key = 'scheduler_idle_max_minutes'`);
      expect(await alarmAt('2026-12-29T10:16:02Z')).toBe(Date.parse('2026-12-29T10:20:00Z'));
      expect(await alarmAt('2026-12-29T10:16:02Z', { SCHEDULER_IDLE_MAX_MINUTES: '0' })).toBe(Date.parse('2026-12-29T10:17:00Z'));
      s.sqlite.exec(`DELETE FROM account_settings WHERE line_account_id = '__global__' AND key = 'scheduler_idle_max_minutes'`);
      expect(await alarmAt('2026-12-29T10:17:02Z')).toBe(Date.parse('2026-12-29T10:30:00Z'));
    } finally { for (const d of opened) d.sqlite.close(); }
  });

  test('ensureArmed() は公開 RPC メソッドとして自己修復ロジックに委譲する', async () => {
    const storage = fakeStorage(null);
    const ctx = fakeCtx(storage);
    const scheduler = new TenantScheduler(ctx as never, {} as never);
    await ctx.ready; // コンストラクタが既にアーム済み

    const armedAtStart = storage.alarm();
    await scheduler.ensureArmed();

    // 既にアーム済みなので ensureArmed() 単体では変化しない（冪等）。
    expect(storage.alarm()).toBe(armedAtStart);
  });
});
