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


report = {'unit': 'sqlite_vm_instructions_not_d1_rows', 'scales': []}
for scale in [1, 100, 1000]:
    db = sqlite3.connect(':memory:')
    db.executescript(spec['schema'])
    db.executemany(
        'INSERT INTO line_accounts(id,channel_id,name,channel_access_token,channel_secret) VALUES (?,?,?,?,?)',
        ((f'account-{i}', f'channel-{i}', f'name-{i}', 'synthetic', 'synthetic')
         for i in range(BASE_ACCOUNTS * scale)))
    measured = [measure(db, q['sql'], q['params']) for q in spec['queries']]
    assert all(rows <= 1 for _, rows in measured), measured
    report['scales'].append({'scale': scale, 'vm': [vm for vm, _ in measured]})
    if scale == 1000:
        # Negative control: a lookup on an unindexed column must be visibly worse.
        scan, _ = measure(db, 'SELECT * FROM line_accounts WHERE name = ?', ['missing'])
        assert scan > max(vm for vm, _ in measured) * 10, (scan, measured)
        report['full_scan_vm'] = scan
    db.close()
for row in report['scales'][1:]:
    for actual, baseline in zip(row['vm'], report['scales'][0]['vm']):
        assert actual <= baseline * 2 + 50, (actual, baseline)
print(json.dumps(report))
