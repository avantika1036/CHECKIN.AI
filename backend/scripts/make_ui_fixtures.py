"""Regenerate frontend/src/__fixtures__/api.json from the REAL backend (run after changing any API response):

    python scripts/make_ui_fixtures.py

It builds a believable day in the TEST database, calls the real endpoints, and saves their answers.
The browser-free screen checks (`npm run test:ui`) render every screen against this file.
"""
import json
import sys
from datetime import datetime, timedelta
from pathlib import Path
from zoneinfo import ZoneInfo

sys.path.insert(0, str(Path(__file__).resolve().parent.parent))

from app.devtools import use_test_database  # noqa: E402

use_test_database()

from fastapi.testclient import TestClient  # noqa: E402

from app import audit, commit, people  # noqa: E402
from app.db import make_pool, migrate  # noqa: E402
from app.llm.fake import FakeProvider  # noqa: E402
from app.main import create_app  # noqa: E402
from app.seed import seed  # noqa: E402

IST = ZoneInfo("Asia/Kolkata")
OUT = Path(__file__).resolve().parent.parent.parent / "frontend" / "src" / "__fixtures__" / "api.json"
MEHRA = {"intent": "register_visitor", "name": {"value": "Rahul Sharma", "evidence": "Rahul Sharma"},
         "phone": {"value": "9876543210", "evidence": "98765 43210"}, "host": {"value": "Dr Anil Mehra", "evidence": "Dr Anil Mehra"},
         "purpose": {"value": "project discussion", "evidence": "a project discussion"}}


def main() -> None:
    now = datetime.now(IST)
    ago = lambda **k: now - timedelta(**k)
    pool = make_pool(); pool.open()
    with pool.connection() as c:
        c.execute("DROP SCHEMA public CASCADE; CREATE SCHEMA public;")
    migrate(pool); seed(pool)

    def add(name, phone, host, status="checked_in", arrived=None, left=None, purpose="project discussion"):
        with pool.connection() as c:
            h = c.execute("SELECT id FROM hosts WHERE tenant_id='uiet' AND name ILIKE %s", (f"%{host}%",)).fetchone()
            v = c.execute("INSERT INTO visitors (tenant_id,name,phone,created_at) VALUES ('uiet',%s,%s,%s) RETURNING id", (name, phone, arrived)).fetchone()
            return c.execute(
                "INSERT INTO visits (tenant_id,visitor_id,host_id,purpose,status,arrived_at,checked_out_at,idempotency_key,config_version,created_by,warnings) "
                "VALUES ('uiet',%s,%s,%s,%s,%s,%s,gen_random_uuid()::text,1,'guard_uiet',%s) RETURNING id::text AS id",
                (v["id"], h["id"], purpose, status, arrived, left,
                 json.dumps(["Outside visiting hours (08:00-18:00): admin approval needed"] if status == "pending_approval" else []))).fetchone()["id"]

    add("Asha Rani", "+919800000001", "Naveen", arrived=ago(minutes=200))                                   # overstaying
    add("Bikram Singh", "+919800000002", "Sunita", arrived=ago(minutes=20), purpose="admission enquiry")
    add("Chetan Das", "+919800000003", "Naveen", status="pending_approval", arrived=ago(minutes=10), purpose="vendor demo")
    add("Divya Roy", "+919800000004", "Sunita", status="checked_out", arrived=ago(minutes=100), left=ago(minutes=40), purpose="fee payment")
    add("Esha Jain", "+919800000005", "Naveen", status="checked_out", arrived=ago(minutes=90), left=ago(minutes=30))
    approved = add("Farid Khan", "+919800000006", "Harpreet", status="pending_approval", arrived=ago(minutes=8), purpose="press interview")
    rejected = add("Gita Pal", "+919800000007", "Harpreet", status="pending_approval", arrived=ago(minutes=7), purpose="sales call")
    commit.decide_visit(pool, tenant_id="uiet", actor="admin_uiet", visit_id=approved, approve=True)         # -> "APPROVED - let in" alert
    commit.decide_visit(pool, tenant_id="uiet", actor="admin_uiet", visit_id=rejected, approve=False)        # -> "REJECTED" alert
    with pool.connection() as c:
        audit.append(c, "uiet", "guard_uiet", "proposal.blocked", {"run_id": "r1", "fields": {"name": "Vikram"},
                     "reasons": ["Visitor is on the blacklist (Banned: repeated trespassing)"]})
        audit.append(c, "uiet", "guard_uiet", "run.cancelled", {"run_id": "r2", "fields": {"name": "Zed"}})
        people.create_request(c, "uiet", "guard_uiet", name="Dr. Anil Mehra", department="Physics", note="visitor waiting at the gate")
    pool.close()

    out = {}
    with TestClient(create_app(provider=FakeProvider(lambda u: MEHRA))) as t:
        tok = lambda u: {"Authorization": "Bearer " + t.post("/api/auth/login", json={"username": u, "password": "changeme123"}).json()["token"]}
        a, g = tok("admin_uiet"), tok("guard_uiet")
        get = lambda path, h: t.get(path, headers=h).json()
        out["dashboard_admin"], out["dashboard_guard"] = get("/api/dashboard", a), get("/api/dashboard", g)
        out["visits"], out["activity"] = get("/api/visits?period=all", a), get("/api/activity", a)
        out["config"], out["audit"], out["verify"] = get("/api/config", a), get("/api/audit", a), get("/api/audit/verify", a)
        out["notifications"], out["hosts"] = get("/api/notifications", a), get("/api/hosts", g)
        out["directory"], out["host_requests"] = get("/api/directory/hosts", a), get("/api/host-requests", a)
        out["card_not_found"] = t.post("/api/runs", json={"text": "Rahul Sharma, 98765 43210, here to meet Dr Anil Mehra for a project discussion"}, headers=g).json()["card"]
    OUT.parent.mkdir(parents=True, exist_ok=True)
    OUT.write_text(json.dumps(out, default=str, ensure_ascii=False, indent=1))
    d = out["dashboard_admin"]
    print("fixture written:", OUT.name, "| decisions:", [(x["visitor"], x["status"]) for x in d["decisions"]],
          "| requests:", [r["name"] for r in d["host_requests"]], "| card host_status:", out["card_not_found"]["host_status"])


if __name__ == "__main__":
    main()
