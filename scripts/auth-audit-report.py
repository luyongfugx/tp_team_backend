"""Generate a private trailing-24h report, with seven days of session history."""
import collections
import datetime as dt
import gzip
import json
import os
from pathlib import Path

os.umask(0o077)
base = Path(os.environ.get("AUTH_AUDIT_DIR", "/var/log/team-backend"))
now = dt.datetime.now(dt.timezone.utc)
errors = collections.Counter()

def rows(name, days):
    cutoff = now - dt.timedelta(days=days)
    for path in sorted(base.glob("auth-" + name + ".log*")):
        if path.stat().st_mtime < cutoff.timestamp():
            continue
        with (gzip.open(path, "rt") if path.suffix == ".gz" else path.open()) as stream:
            for line in stream:
                try:
                    row = json.loads(line)
                    when = dt.datetime.fromisoformat(row["timestamp"].replace("Z", "+00:00"))
                    if cutoff <= when <= now:
                        yield row
                except (ValueError,KeyError,TypeError):
                    errors[name] += 1

owners, devices, logout, deleted = {}, {}, {}, {}
for x in rows("session", 7):
    uid = x["userID"]
    if x["event"] == "ACCOUNT_DELETED":
        deleted[uid] = x["timestamp"]
        continue
    key = x["tokenHash"]
    owners[key] = uid
    if x.get("appInstanceID"):
        devices[key] = x["appInstanceID"]
    if x["event"] == "LOGOUT":
        logout[key] = x["timestamp"]

groups = collections.Counter()
minutes = collections.Counter()
reasons = collections.Counter()
routes = collections.Counter()
sources = collections.Counter()
for x in rows("401", 1):
    source = x.get("requestSource") or "unknown"
    sources[source] += 1
    key = x.get("tokenHash")
    uid = owners.get(key)
    reason = x["reason"]
    if reason == "SESSION_NOT_FOUND" and (
        logout.get(key, "~") <= x["timestamp"] or deleted.get(uid, "~") <= x["timestamp"]
    ):
        reason = "SESSION_REVOKED"
    reasons[reason] += 1
    routes[x["api"]] += 1
    minutes[x["timestamp"][:16] + "Z"] += 1
    groups[(key, uid, x.get("appInstanceID") or devices.get(key), x.get("ip"),
            x.get("platform"), x.get("appVersion"), source, reason, x["api"])] += 1

names = ("tokenHash", "userID", "appInstanceID", "ip", "platform", "appVersion", "requestSource", "reason", "api")
report = dict(asOf=now.isoformat(), hours=24, total=sum(routes.values()), byReason=reasons,
              byRoute=routes, byRequestSource=sources, byMinuteUTC=minutes, invalidLines=errors,
              top=[dict(zip(names,k), count=v) for k,v in groups.most_common(100)])
temp = base / ".auth-report.tmp"
temp.write_text(json.dumps(report,ensure_ascii=False,indent=2)+"\n")
temp.replace(base / "auth-report.json")
