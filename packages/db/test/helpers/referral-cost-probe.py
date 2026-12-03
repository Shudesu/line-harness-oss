"""Local synthetic complexity check. VM instructions are NOT D1 billable rows.

Input SQL is captured by calling the production ledger helper, never copied here.
"""
import json
import sqlite3
import sys

payload = json.load(sys.stdin)
sql, params = payload["query"]["sql"], payload["query"]["params"]
report = {"unit": "sqlite_vm_instructions_not_d1_rows", "sqlite_version": sqlite3.sqlite_version,
          "introducer_history": []}

for scale in [1, 100, 1000]:
    db = sqlite3.connect(":memory:", cached_statements=0)
    db.executescript(payload["schema"])
    db.execute("INSERT INTO users(id,display_name) VALUES ('target-user','Synthetic')")
    db.execute("INSERT INTO friends(id,line_user_id,user_id) VALUES ('target','synthetic-target','target-user')")
    db.execute("INSERT INTO mileage_programs(id,code,name,status,created_at,updated_at) VALUES ('default','default','Synthetic','active','2026-01-01','2026-01-01')")
    db.execute("INSERT INTO mileage_rules(id,program_id,name,event_type,amount,created_at,updated_at) VALUES ('rule-1','default','Synthetic','test',50,'2026-01-01','2026-01-01')")
    db.executemany("""INSERT INTO mileage_ledger
      (id,program_id,beneficiary_user_id,beneficiary_friend_id,mileage_rule_id,entry_type,status,
       amount,reason,source,idempotency_key,metadata,occurred_at,created_at)
      VALUES (?,'default','target-user','target','rule-1','grant','available',50,'synthetic','test',?,
       '{"beneficiaryType":"referrer","ruleId":"rule-1"}','2026-01-01','2026-01-01')""",
       ((f"own-{i}", f"rule:rule-1:referrer:user:target-user:referred:user:{i}") for i in range(100 * scale)))
    db.commit()
    steps = 0

    def tick():
        global steps
        steps += 10
        return int(steps > 30_000_000)

    db.set_progress_handler(tick, 10)
    changed = db.execute(sql, params).rowcount
    db.set_progress_handler(None, 0)
    assert changed == 1, "A new referred person must still be rewarded"
    report["introducer_history"].append({"scale": scale, "rows": 100 * scale, "vm_instructions_approx": steps})
    db.close()

baseline = max(100, report["introducer_history"][0]["vm_instructions_approx"])
assert report["introducer_history"][-1]["vm_instructions_approx"] <= baseline * 2, "Introducer-history scan"
print(json.dumps(report))
