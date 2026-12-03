"""Synthetic in-memory measurements of SQL captured from the production helpers."""
import json
import sqlite3
import sys

spec = json.load(sys.stdin)
BASE_ACCOUNTS = 10


def measure(db, sql, params):
    steps = 0

    def progress():
        nonlocal steps
        steps += 1
        return 0

    db.set_progress_handler(progress, 1)
    rows = db.execute(sql, params).fetchall()
    db.set_progress_handler(None, 0)
    return steps, len(rows)


def within_scale_bound(actual, baseline):
    return actual <= baseline * 2 + 50


report = {'unit': 'sqlite_vm_instructions_not_d1_rows', 'scales': []}
for scale in [1, 100, 1000]:
    db = sqlite3.connect(':memory:')
    db.executescript(spec['schema'])
    # Place the bound sender last so even a scan with LIMIT 1 grows with scale.
    account_ids = list(range(BASE_ACCOUNTS * scale))
    account_ids.remove(5)
    account_ids.append(5)
    db.executemany(
        'INSERT INTO line_accounts(id,channel_id,name,channel_access_token,channel_secret) VALUES (?,?,?,?,?)',
        ((f'account-{i}', f'channel-{i}', f'name-{i}', 'synthetic', 'synthetic')
         for i in account_ids))
    measured = [measure(db, q['sql'], q['params']) for q in spec['queries']]
    assert all(rows <= 1 for _, rows in measured), measured
    report['scales'].append({'scale': scale, 'vm': [vm for vm, _ in measured]})
    # Unary + prevents SQLite from using the primary-key index for this lookup.
    scan, _ = measure(db, 'SELECT * FROM line_accounts WHERE +id = ? LIMIT 1', ['account-5'])
    if scale == 1:
        scan_baseline = scan
    elif scale == 1000:
        assert not within_scale_bound(scan, scan_baseline), (scan, scan_baseline)
        report['full_scan_vm'] = scan
    db.close()
for row in report['scales'][1:]:
    for actual, baseline in zip(row['vm'], report['scales'][0]['vm']):
        assert within_scale_bound(actual, baseline), (actual, baseline)
print(json.dumps(report))
