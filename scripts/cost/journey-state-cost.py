"""Synthetic in-memory measurements of the SQL issued by /api/journey/*."""
import json
import sqlite3
import sys

spec = json.load(sys.stdin)
BASE = {'accounts': 101, 'friends': 100, 'tags': 40}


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
    accounts = BASE['accounts'] * scale
    friends = BASE['friends'] * scale
    tags = BASE['tags'] * scale
    # The observed account, friend and tags go last, so that even a scan that
    # stops at the first match grows with the size of the workspace.
    db.executemany(
        'INSERT INTO line_accounts(id,channel_id,name,channel_access_token,channel_secret) VALUES (?,?,?,?,?)',
        ((f'x-{i}', f'channel-{i}', f'name-{i}', 'synthetic', 'synthetic') for i in range(accounts - 1)))
    db.execute("INSERT INTO line_accounts(id,channel_id,name,channel_access_token,channel_secret) "
               "VALUES ('z','channel-z','Z','synthetic','synthetic')")
    db.executemany('INSERT INTO users(id) VALUES (?)', ((f'x-{i}',) for i in range(friends - 1)))
    db.execute("INSERT INTO users(id) VALUES ('z')")
    # Every friend is in the observed account: the worst case for the account filter.
    db.executemany(
        "INSERT INTO friends(id,line_user_id,line_account_id,user_id) VALUES (?,?,'z',?)",
        ((f'x-{i}', f'line-{i}', f'x-{i}') for i in range(friends - 1)))
    db.execute("INSERT INTO friends(id,line_user_id,line_account_id,user_id) VALUES ('z','line-z','z','z')")
    db.executemany('INSERT INTO tags(id,name) VALUES (?,?)', ((f'x-{i}', f'x-{i}') for i in range(tags - 20)))
    db.executemany('INSERT INTO tags(id,name) VALUES (?,?)', ((f't{i}', f't{i}') for i in range(20)))
    # Everyone carries a requested tag; the observed friend carries every tag.
    db.executemany('INSERT INTO friend_tags(friend_id,tag_id) VALUES (?,?)',
                   ((f'x-{i}', 't19') for i in range(friends - 1)))
    db.execute("INSERT INTO friend_tags(friend_id,tag_id) SELECT 'z', id FROM tags")
    db.commit()

    measured = {name: measure(db, q['sql'], q['params']) for name, q in spec['queries'].items()}
    assert measured['accounts'][1] <= 101, measured
    assert measured['friend'][1] == 1, measured
    report['scales'].append({'scale': scale, 'vm': {name: vm for name, (vm, _) in measured.items()}})
    # Unary + prevents SQLite from using the primary-key index: the control that
    # proves this bound would catch a full scan.
    scan, _ = measure(db, 'SELECT id FROM friends WHERE +id = ? LIMIT 1', ['z'])
    if scale == 1:
        scan_baseline = scan
    else:
        assert not within_scale_bound(scan, scan_baseline), (scan, scan_baseline)
        report['full_scan_vm'] = scan
    db.close()
for row in report['scales'][1:]:
    for name, actual in row['vm'].items():
        baseline = report['scales'][0]['vm'][name]
        assert within_scale_bound(actual, baseline), (name, actual, baseline)
print(json.dumps(report))
