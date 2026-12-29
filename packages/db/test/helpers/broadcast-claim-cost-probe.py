"""Synthetic in-memory measurements of the broadcast start claim captured from the API."""
import json
import sqlite3
import sys

spec = json.load(sys.stdin)
BASE_BROADCASTS = 10
sql, params = spec['query']['sql'], spec['query']['params']


def measure(db, statement):
    steps = 0

    def progress():
        nonlocal steps
        steps += 1
        return 0

    db.set_progress_handler(progress, 1)
    changed = db.execute(statement, params).rowcount
    db.set_progress_handler(None, 0)
    db.rollback()
    return steps, changed


def within_scale_bound(actual, baseline):
    return actual <= baseline * 2 + 50


# Unary + prevents SQLite from using the primary-key index.
scan_sql = sql.replace('WHERE id = ?', 'WHERE +id = ?')
assert scan_sql != sql, sql
report = {'unit': 'sqlite_vm_instructions_not_d1_rows', 'scales': []}
scans = []
for scale in [1, 100, 1000]:
    db = sqlite3.connect(':memory:')
    db.executescript(spec['schema'])
    # The claimed row goes last so even an early-exit scan grows with scale.
    db.executemany(
        "INSERT INTO broadcasts(id,title,message_type,message_content,target_type,line_account_id) "
        "VALUES (?,'Announcement','text','hello','all','account-5')",
        ((f'other-{i}',) for i in range(BASE_BROADCASTS * scale)))
    db.execute(
        "INSERT INTO broadcasts(id,title,message_type,message_content,target_type,line_account_id) "
        "VALUES ('target','Announcement','text','hello','all','account-5')")
    db.commit()
    vm, changed = measure(db, sql)
    assert changed == 1, changed
    report['scales'].append({'scale': scale, 'vm': vm})
    scans.append(measure(db, scan_sql)[0])
    db.close()
for row in report['scales'][1:]:
    assert within_scale_bound(row['vm'], report['scales'][0]['vm']), report
assert not within_scale_bound(scans[-1], scans[0]), scans
report['full_scan_vm'] = scans[-1]
print(json.dumps(report))
