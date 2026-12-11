"""Count SQLite VM instructions for the scenario claim queries on synthetic data.

Reads {"schema", "queries"} as JSON on stdin. The unit is SQLite VM
instructions, not D1 billed rows.
"""
import json
import sqlite3
import sys

payload = json.load(sys.stdin)


def measure(db, sql, params):
    steps = 0

    def tick():
        nonlocal steps
        steps += 1
        return 0

    db.execute("BEGIN")
    db.set_progress_handler(tick, 1)
    cursor = db.execute(sql, params)
    rows = cursor.fetchall()
    changed = cursor.rowcount
    db.set_progress_handler(None, 1)
    db.execute("ROLLBACK")
    # Every statement must hit the target row, otherwise the count means nothing.
    assert len(rows) == 1 or changed == 1, (sql, rows, changed)
    return steps


def seed(scale):
    db = sqlite3.connect(":memory:", isolation_level=None)
    db.executescript(payload["schema"])
    count = 100 * scale
    db.execute("BEGIN")
    db.executemany(
        "INSERT INTO scenarios(id,name,trigger_type) VALUES(?,?,'manual')",
        [("target-scenario", "target")] + [(f"s{i}", "other") for i in range(count)],
    )
    db.executemany(
        "INSERT INTO friend_scenarios(id,friend_id,scenario_id,current_step_order,status,updated_at)"
        " VALUES(?,?,?,0,?,?)",
        [(f"fs{i}", f"f{i}", "target-scenario", "delivering", "token") for i in range(count)],
    )
    db.execute("COMMIT")
    return db


def target(db, status):
    db.execute("DELETE FROM friend_scenarios WHERE id='target'")
    db.execute(
        "INSERT INTO friend_scenarios(id,friend_id,scenario_id,current_step_order,status,updated_at)"
        " VALUES('target','target-friend','target-scenario',0,?,'token')",
        (status,),
    )


report = {"unit": "sqlite_vm_instructions_not_d1_rows", "growth": []}
for scale in (1, 100, 1000):
    db = seed(scale)
    counts = []
    # claim runs on an 'active' row; recheck and release on a 'delivering' one.
    for query, status in zip(payload["queries"], ("active", "delivering", "delivering")):
        target(db, status)
        counts.append(measure(db, query["sql"], query["params"]))
    report["growth"].append({"scale": scale, "vm_instructions": counts})
    # Negative control: the same recheck with the primary-key lookup disabled.
    recheck = payload["queries"][1]
    assert "fs.id = ?" in recheck["sql"]
    bad = recheck["sql"].replace("fs.id = ?", "+fs.id = ?").replace("fs.scenario_id = s.id", "+fs.scenario_id = s.id")
    report.setdefault("full_scan_control", []).append(measure(db, bad, recheck["params"]))
    db.close()

print(json.dumps(report))
