import tempfile, datetime, gzip, json, os, subprocess
from pathlib import Path
with tempfile.TemporaryDirectory() as folder:
    base=Path(folder)
    now=datetime.datetime.now(datetime.timezone.utc)
    def row(age,**kw):
        return json.dumps(dict(timestamp=(now-datetime.timedelta(hours=age)).isoformat(), **kw))+"\n"
    with gzip.open(base/"auth-session.log.2.gz","wt") as f:
        f.write(row(40,event="OBSERVED",tokenHash="a",userID="u",appInstanceID="d"))
        f.write(row(30,event="LOGOUT",tokenHash="a",userID="u"))
    (base/"auth-401.log").write_text("junk\n"+''.join(row(h,tokenHash=key,requestSource="upload_reconcile" if key=="a" else None,api="/api/feed/list",reason="SESSION_NOT_FOUND") for h,key in [(25,"b"),(1,"a"),(2,"a"),(1,"b")]))
    subprocess.run(["python3",str(Path(__file__).with_name("auth-audit-report.py"))],check=True,env=dict(os.environ,AUTH_AUDIT_DIR=folder))
    report=json.loads((base/"auth-report.json").read_text())
    assert report["total"]==3 and report["byReason"]=={"SESSION_REVOKED":2,"SESSION_NOT_FOUND":1}
    assert report["invalidLines"]=={"401":1}
    assert report["top"][0]["appInstanceID"]=="d" and report["top"][0]["userID"]=="u"
    assert (base/"auth-report.json").stat().st_mode & 0o777 == 0o600
    assert report["byRequestSource"]=={"upload_reconcile":2,"unknown":1}
    assert report["top"][0]["requestSource"]=="upload_reconcile"
    print("report OK")
