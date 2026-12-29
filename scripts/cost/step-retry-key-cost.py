"""Synthetic in-memory measurement of the step retry-key lookup."""
import json
import sqlite3
import sys

spec = json.load(sys.stdin)
sql, params = spec['query']['sql'], spec['query']['params']
BASE = 100
INSERT = ("INSERT INTO messages_log(id,friend_id,direction,message_type,content,created_at) "
          "VALUES (?,?,'outgoing','text','synthetic','2020-01-01T00:00:00.000+09:00')")


def measure(db, statement, values):
    steps = 0

    def progress():
        nonlocal steps
        steps += 1
        return 0

    db.set_progress_handler(progress, 1)
    db.execute(statement, values).fetchall()
    db.set_progress_handler(None, 0)
    return steps


report = {'unit': 'sqlite_vm_instructions_not_d1_rows', 'vm': [], 'whole_history_vm': []}
for scale in [1, 100, 1000]:
    db = sqlite3.connect(':memory:')
    db.executescript(spec['schema'])
    db.execute('PRAGMA foreign_keys=OFF')
    # Half is the observed friend's own old history, half other friends'.
    db.executemany(INSERT, ((f'f-{i}', 'f') for i in range(BASE * scale)))
    db.executemany(INSERT, ((f'x-{i}', f'x-{i}') for i in range(BASE * scale)))
    report['vm'].append(measure(db, sql, params))
    # Control: without the time bound the whole history is read.
    report['whole_history_vm'].append(
        measure(db, sql, [params[0], '', params[2]]))
    db.close()
bound = report['vm'][0] * 2 + 50
assert all(vm <= bound for vm in report['vm'][1:]), report
assert all(vm > bound for vm in report['whole_history_vm'][1:]), report
print(json.dumps(report))
