"""Dashboards: every number is checked against data whose times we control exactly."""
from datetime import datetime, timedelta
from zoneinfo import ZoneInfo

import pytest
from fastapi.testclient import TestClient

from app import commit, reports
from app.config_schema import TenantConfig
from app.llm.fake import FakeProvider
from app.main import create_app
from app.seed import UIET
from app.settings import get_settings

IST = ZoneInfo("Asia/Kolkata")
NOW = datetime(2026, 10, 5, 15, 0, tzinfo=IST)                 # "now" in every test: Monday 15:00 India time
CFG = TenantConfig.model_validate(UIET)                        # overstay after 180 minutes
PW = get_settings().seed_password


def ago(**kw):
    return NOW - timedelta(**kw)


def add_visit(pool, name, phone, host_like, status="checked_in", arrived=None, left=None, purpose="meeting",
              tenant="uiet", visitor_created=None):
    """Insert a visit with exact times (the normal code path always uses the real clock)."""
    arrived = arrived or ago(minutes=30)
    with pool.connection() as c:
        host = c.execute("SELECT id FROM hosts WHERE tenant_id = %s AND name ILIKE %s", (tenant, f"%{host_like}%")).fetchone()
        v = c.execute("INSERT INTO visitors (tenant_id, name, phone, created_at) VALUES (%s,%s,%s,%s) "
                      "ON CONFLICT (tenant_id, phone) DO UPDATE SET name = visitors.name RETURNING id",
                      (tenant, name, phone, visitor_created or arrived)).fetchone()
        return c.execute(
            "INSERT INTO visits (tenant_id, visitor_id, host_id, purpose, status, arrived_at, checked_out_at, "
            "idempotency_key, config_version, created_by) VALUES (%s,%s,%s,%s,%s,%s,%s,gen_random_uuid()::text,1,'t') "
            "RETURNING id::text AS id", (tenant, v["id"], host["id"], purpose, status, arrived, left)).fetchone()["id"]


@pytest.fixture()
def busy_day(seeded):
    """A believable day at UIET."""
    add_visit(seeded, "Asha Rani", "+919800000001", "Naveen", arrived=ago(hours=5))                      # inside 5h -> overstaying
    add_visit(seeded, "Bikram Singh", "+919800000002", "Sunita", arrived=ago(minutes=20))                # inside 20 min
    add_visit(seeded, "Chetan Das", "+919800000003", "Naveen", status="pending_approval", arrived=ago(minutes=10))
    add_visit(seeded, "Divya Roy", "+919800000004", "Sunita", status="checked_out", arrived=ago(hours=4), left=ago(hours=3))   # stayed 60
    add_visit(seeded, "Esha Jain", "+919800000005", "Naveen", status="checked_out", arrived=ago(hours=3), left=ago(hours=2))   # stayed 60
    add_visit(seeded, "Farid Khan", "+919800000006", "Harpreet", status="auto_closed", arrived=ago(hours=6), left=ago(hours=1))
    add_visit(seeded, "Gita Pal", "+919800000007", "Harpreet", status="rejected", arrived=ago(hours=2))
    add_visit(seeded, "Old Timer", "+919800000008", "Naveen", arrived=NOW.replace(hour=0, minute=0) - timedelta(hours=3))   # arrived YESTERDAY, still inside
    add_visit(seeded, "Yesterday Gone", "+919800000009", "Naveen", status="checked_out",
              arrived=NOW.replace(hour=0, minute=0) - timedelta(hours=8), left=NOW.replace(hour=0, minute=0) - timedelta(hours=7))
    add_visit(seeded, "Greenview Guest", "+919811111111", "Kapoor", tenant="greenview", arrived=ago(minutes=5))   # someone else's data
    return seeded


def dash(pool, admin=True):
    with pool.connection() as c:
        return reports.dashboard(c, "uiet", CFG, NOW, is_admin=admin)


# ------------------------------------------------------------------ the numbers
def test_counters(busy_day):
    t = dash(busy_day)["today"]
    assert t["registered"] == 7                       # 7 arrived today (yesterday's two don't count), any status
    assert t["inside"] == 3                           # Asha, Bikram, Old Timer (still inside from yesterday)
    assert t["pending"] == 1 and t["rejected"] == 0   # rejected rows have no decision time in this fixture
    assert t["left"] == 3                             # Divya, Esha, Farid (Yesterday Gone left yesterday)
    assert t["avg_minutes"] == 60                     # only real check-outs, not auto-closed ones


def test_returning_visitors_are_counted(busy_day):
    assert dash(busy_day)["today"]["returning"] == 0
    # a person first seen 3 days ago arrives again today (new phone number so the helper creates a fresh visitor row)
    add_visit(busy_day, "Ravi Regular", "+919800000011", "Sunita", arrived=ago(minutes=5), visitor_created=ago(days=3))
    d = dash(busy_day)
    assert d["today"]["returning"] == 1 and d["today"]["registered"] == 8


def test_overstaying_uses_the_organisations_threshold(busy_day):
    d = dash(busy_day)
    assert [r["visitor"] for r in d["overstaying"]] == ["Old Timer", "Asha Rani"]          # longest first
    assert d["overstay_minutes"] == 180
    assert all(not r["overstay"] for r in d["inside"] if r["visitor"] == "Bikram Singh")


def test_somebody_still_inside_from_yesterday_is_listed(busy_day):
    assert "Old Timer" in [r["visitor"] for r in dash(busy_day)["inside"]]


def test_hourly_and_top_hosts(busy_day):
    d = dash(busy_day)
    assert len(d["hourly"]) == 24 and sum(h["count"] for h in d["hourly"]) == d["today"]["registered"]
    assert d["top_hosts"][0]["n"] >= d["top_hosts"][-1]["n"]
    assert d["top_hosts"][0]["name"] in {"Dr. Naveen Aggarwal", "Prof. Sunita Verma", "Mr. Harpreet Singh"}


def test_organisations_never_see_each_others_numbers(busy_day):
    with busy_day.connection() as c:
        g = reports.dashboard(c, "greenview", TenantConfig.model_validate(__import__("app.seed", fromlist=["x"]).GREENVIEW),
                              NOW, is_admin=True)
    assert g["today"]["registered"] == 1 and [r["visitor"] for r in g["inside"]] == ["Greenview Guest"]


def test_guards_get_masked_phones_admins_get_full(busy_day):
    assert dash(busy_day, admin=False)["inside"][0]["phone"] == "+91 ••••• ••001" or "•" in dash(busy_day, admin=False)["inside"][0]["phone"]
    assert dash(busy_day, admin=True)["inside"][0]["phone"].startswith("+919")
    assert "blocked_recent" in dash(busy_day, admin=True) and "blocked_recent" not in dash(busy_day, admin=False)


def test_blocked_attempts_are_counted_once_per_attempt(busy_day):
    """The audit log stamps the real clock, so this test asks the dashboard about the real 'now'."""
    from app import audit
    real_now = datetime.now(IST)
    with busy_day.connection() as c:
        for _ in range(3):                                                      # the SAME attempt re-checked 3 times
            audit.append(c, "uiet", "guard_uiet", "proposal.blocked",
                         {"run_id": "run-1", "fields": {"name": "Vikram"}, "reasons": ["Visitor is on the blacklist"]})
        audit.append(c, "uiet", "guard_uiet", "proposal.blocked", {"run_id": "run-2", "fields": {"name": "Zed"}, "reasons": ["x"]})
        d = reports.dashboard(c, "uiet", CFG, real_now, is_admin=True)
    assert d["today"]["blocked_attempts"] == 2
    assert d["blocked_recent"][0]["name"] == "Zed" and d["blocked_recent"][1]["reasons"] == ["Visitor is on the blacklist"]


def test_empty_day_does_not_crash(seeded):
    d = dash(seeded)
    assert d["today"]["registered"] == 0 and d["today"]["avg_minutes"] is None and d["inside"] == [] and d["recent"] == []


# ------------------------------------------------------------------ visits list
def lst(pool, **kw):
    with pool.connection() as c:
        return reports.list_visits(c, "uiet", CFG, NOW, **kw)


def test_period_filter(busy_day):
    today = {r["visitor"] for r in lst(busy_day, period="today")}
    assert "Yesterday Gone" not in today and "Old Timer" in today              # open visits always show
    assert "Yesterday Gone" in {r["visitor"] for r in lst(busy_day, period="7d")}
    assert len(lst(busy_day, period="all")) == 9


def test_status_filter_and_duration(busy_day):
    rows = lst(busy_day, status="checked_out", period="all")
    assert {r["visitor"] for r in rows} == {"Divya Roy", "Esha Jain", "Yesterday Gone"}
    assert {r["minutes"] for r in rows} == {60}
    inside = {r["visitor"]: r for r in lst(busy_day, status="checked_in")}
    assert inside["Bikram Singh"]["minutes"] == 20 and inside["Asha Rani"]["overstay"] is True


def test_limit(busy_day):
    assert len(lst(busy_day, period="all", limit=3)) == 3


# ------------------------------------------------------------------ activity feed
def test_activity_is_written_in_plain_english(seeded):
    from app import audit
    fields = {"name": "Rahul Sharma", "phone": "98765 43210", "host": "Naveen Aggarwal", "purpose": "project"}
    r = commit.commit_registration(seeded, tenant_id="uiet", actor="guard_uiet", fields=fields,
                                   host_id=_host(seeded, "Naveen"), idempotency_key="k1", now=NOW)
    commit.commit_checkout(seeded, tenant_id="uiet", actor="guard_uiet", visit_id=r["visit_id"])
    with seeded.connection() as c:
        audit.append(c, "uiet", "guard_uiet", "proposal.blocked", {"run_id": "x", "fields": {"name": "Vikram"},
                                                                   "reasons": ["Visitor is on the blacklist"]})
        feed = reports.activity(c, "uiet", 10)
    texts = [f["text"] for f in feed]
    assert texts[0] == "Blocked: Vikram - Visitor is on the blacklist" and feed[0]["level"] == "alert"
    assert "guard_uiet checked Rahul Sharma out" in texts[1]
    assert "guard_uiet registered Rahul Sharma to meet Dr. Naveen Aggarwal" in texts[2]


def _host(pool, like):
    with pool.connection() as c:
        return c.execute("SELECT id::text AS id FROM hosts WHERE name ILIKE %s AND tenant_id = 'uiet'", (f"%{like}%",)).fetchone()["id"]


def test_unknown_events_still_render():
    assert reports.describe_event({"event_type": "weird.thing", "actor": "x", "payload": {}})["text"] == "x: weird.thing"


# ------------------------------------------------------------------ CSV
def test_csv_blocks_formula_injection():
    assert reports.csv_safe("=HYPERLINK(\"http://evil\")") == "'=HYPERLINK(\"http://evil\")"
    for bad in ("+1", "-1", "@SUM(A1)"):
        assert reports.csv_safe(bad).startswith("'")
    assert reports.csv_safe("normal") == "normal" and reports.csv_safe(None) == ""


def test_csv_content(busy_day):
    add_visit(busy_day, "Mallory", "+919800000010", "Naveen", purpose='=cmd|"/c calc"!A1')
    text = reports.visits_csv(lst(busy_day, period="all"), "Asia/Kolkata")
    lines = text.strip().splitlines()
    assert lines[0].startswith("visit_id,visitor,phone,meeting,purpose,status,arrived,left,minutes,warnings")
    assert len(lines) == 11 and "'=cmd" in text and "\r\n=cmd" not in text


# ------------------------------------------------------------------ rules in plain words
def test_rules_in_plain_words():
    d = reports.describe_config(CFG)
    plain = {r["id"]: r["plain"] for r in d["rules"]}
    assert plain["office_hours"] == "Arrivals outside 08:00-18:00 need admin approval."
    assert plain["blacklist"] == "Visitors whose phone is on the blacklist are refused."
    assert "press, media, vendor, sales" in plain["press_vendor"]
    assert d["overstay_minutes"] == 180 and d["required_fields"] == ["name", "phone", "host", "purpose"]


def test_phone_masking():
    assert reports.mask_phone("+919876543210") == "+91 ••••• ••210"
    assert reports.mask_phone(None) is None and reports.mask_phone("123") == "123"


def test_period_boundaries_follow_the_organisations_clock():
    late = datetime(2026, 10, 5, 23, 50, tzinfo=IST)                       # 18:20 UTC: still Oct 5 locally AND in UTC
    assert reports.day_start(late, "Asia/Kolkata") == datetime(2026, 10, 5, 0, 0, tzinfo=IST)
    just_after_midnight_ist = datetime(2026, 10, 6, 0, 10, tzinfo=IST)      # 18:40 UTC on Oct 5
    assert reports.day_start(just_after_midnight_ist, "Asia/Kolkata").day == 6   # a UTC-based "today" would say the 5th
    assert reports.period_start(NOW, "Asia/Kolkata", "7d") == datetime(2026, 9, 29, 0, 0, tzinfo=IST)
    assert reports.period_start(NOW, "Asia/Kolkata", "all") is None


# ------------------------------------------------------------------ over HTTP
@pytest.fixture()
def api(busy_day):
    with TestClient(create_app(provider=FakeProvider(lambda u: {}), clock=lambda: NOW)) as c:
        yield c


def login(c, user):
    return {"Authorization": "Bearer " + c.post("/api/auth/login", json={"username": user, "password": PW}).json()["token"]}


def test_dashboard_over_http_and_roles(api):
    g, a = login(api, "guard_uiet"), login(api, "admin_uiet")
    dg, da = api.get("/api/dashboard", headers=g).json(), api.get("/api/dashboard", headers=a).json()
    assert dg["today"] == {**da["today"]} and "blocked_recent" not in dg and "blocked_recent" in da
    assert "•" in dg["inside"][0]["phone"] and "•" not in da["inside"][0]["phone"]
    assert api.get("/api/dashboard").status_code == 401


def test_visits_endpoint_filters_and_masks(api):
    g = login(api, "guard_uiet")
    rows = api.get("/api/visits?status=checked_out&period=all", headers=g).json()
    assert len(rows) == 3 and all("•" in r["phone"] for r in rows)
    assert api.get("/api/visits?period=forever", headers=g).status_code == 422


def test_export_is_admin_only_and_audited(api):
    assert api.get("/api/visits/export.csv", headers=login(api, "guard_uiet")).status_code == 403
    a = login(api, "admin_uiet")
    r = api.get("/api/visits/export.csv?period=all", headers=a)
    assert r.status_code == 200 and r.headers["content-type"].startswith("text/csv")
    assert "attachment; filename=\"visits-all-2026-10-05.csv\"" == r.headers["content-disposition"]
    assert "Asha Rani" in r.text and "+919800000001" in r.text                        # admin export has full numbers
    assert "export.csv" in [e["event_type"] for e in api.get("/api/audit", headers=a).json()]


def test_one_tap_checkout(api, busy_day):
    g = login(api, "guard_uiet")
    vid = next(r["id"] for r in api.get("/api/visits?status=checked_in", headers=g).json() if r["visitor"] == "Bikram Singh")
    assert api.post(f"/api/visits/{vid}/checkout", headers=g).json()["status"] == "checked_out"
    assert api.post(f"/api/visits/{vid}/checkout", headers=g).json()["already_done"] is True      # double tap is harmless
    assert api.post("/api/visits/00000000-0000-0000-0000-000000000000/checkout", headers=g).status_code == 409
    other = login(api, "guard_greenview")
    other_vid = next(r["id"] for r in api.get("/api/visits?status=checked_in", headers=g).json() if r["visitor"] == "Asha Rani")
    assert api.post(f"/api/visits/{other_vid}/checkout", headers=other).status_code == 409        # not your organisation


def test_activity_and_config_endpoints(api):
    assert api.get("/api/activity", headers=login(api, "guard_uiet")).status_code == 403
    assert api.get("/api/activity", headers=login(api, "admin_uiet")).status_code == 200
    cfg = api.get("/api/config", headers=login(api, "guard_greenview")).json()
    assert cfg["display_name"].startswith("Greenview") and cfg["required_fields"] == ["name", "host", "purpose"]
    assert cfg["overstay_minutes"] == 360


# ------------------------------------------------------------------ approvals reach the guard's screen
def test_admin_decisions_appear_for_the_guard_then_expire(seeded):
    from datetime import timezone
    real_now = datetime.now(timezone.utc)
    ok = add_visit(seeded, "Approved Person", "+919800000021", "Naveen", status="pending_approval", arrived=real_now - timedelta(minutes=5))
    no = add_visit(seeded, "Refused Person", "+919800000022", "Sunita", status="pending_approval", arrived=real_now - timedelta(minutes=4))
    add_visit(seeded, "Normal Person", "+919800000023", "Naveen", arrived=real_now - timedelta(minutes=3))          # no admin involved
    commit.decide_visit(seeded, tenant_id="uiet", actor="admin_uiet", visit_id=ok, approve=True)
    commit.decide_visit(seeded, tenant_id="uiet", actor="admin_uiet", visit_id=no, approve=False)
    with seeded.connection() as c:
        d = reports.dashboard(c, "uiet", CFG, real_now + timedelta(seconds=2), is_admin=False)      # a GUARD's view
        later = reports.dashboard(c, "uiet", CFG, real_now + timedelta(minutes=16), is_admin=False)
    by_name = {x["visitor"]: x for x in d["decisions"]}
    assert set(by_name) == {"Approved Person", "Refused Person"}                                    # normal check-ins are not decisions
    assert by_name["Approved Person"]["status"] == "checked_in" and by_name["Approved Person"]["decided_by"] == "admin_uiet"
    assert by_name["Refused Person"]["status"] == "rejected"
    assert [x["visitor"] for x in d["inside"]].count("Approved Person") == 1                        # and they are now 'inside'
    assert d["pending"] == [] and later["decisions"] == []                                          # the alert fades after 15 minutes


def test_decisions_are_scoped_to_the_organisation(seeded):
    from datetime import timezone
    real_now = datetime.now(timezone.utc)
    v = add_visit(seeded, "Other Org", "+919811111122", "Kapoor", status="pending_approval", arrived=real_now - timedelta(minutes=2), tenant="greenview")
    commit.decide_visit(seeded, tenant_id="greenview", actor="admin_greenview", visit_id=v, approve=True)
    with seeded.connection() as c:
        assert reports.dashboard(c, "uiet", CFG, real_now, is_admin=True)["decisions"] == []
