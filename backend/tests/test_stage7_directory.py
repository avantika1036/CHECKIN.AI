"""Adding people to the directory, guard requests for missing people, and the full 'host not listed' story."""
from datetime import datetime
from zoneinfo import ZoneInfo

import pytest
from fastapi.testclient import TestClient

from app import directory, people, reports
from app.llm.fake import FakeProvider
from app.main import create_app
from app.settings import get_settings

IST = ZoneInfo("Asia/Kolkata")
PW = get_settings().seed_password


def conn_of(pool):
    return pool.connection()


# ------------------------------------------------------------------ validation
@pytest.mark.parametrize("kw", [
    {"name": ""}, {"name": "A"}, {"name": "12345"}, {"name": "x" * 101},
    {"name": "Dr. Mehra", "email": "not-an-email"},
    {"name": "Dr. Mehra", "aliases": ["a" * 61]},
    {"name": "Dr. Mehra", "aliases": [f"alias{i}" for i in range(11)]},
])
def test_bad_input_is_rejected(seeded, kw):
    with conn_of(seeded) as c, pytest.raises(people.HostInputError):
        people.create_host(c, "uiet", "admin_uiet", **kw)


def test_aliases_are_cleaned(seeded):
    with conn_of(seeded) as c:
        h = people.create_host(c, "uiet", "admin_uiet", name="  Dr. Anil Mehra ", aliases=["mehra sir", " ", "MEHRA SIR", "मेहरा"])
    assert h["name"] == "Dr. Anil Mehra" and h["aliases"] == ["mehra sir", "मेहरा"]          # blank and repeated removed


# ------------------------------------------------------------------ adding people
def test_added_person_can_immediately_be_met_in_any_script(seeded):
    with conn_of(seeded) as c:
        assert directory.resolve_host(c, "uiet", "Dr Mehra").status == "not_found"            # the problem
        people.create_host(c, "uiet", "admin_uiet", name="Dr. Anil Mehra", department="Physics",
                           email="mehra@example.edu", aliases=["मेहरा सर", "ਮਹਿਰਾ"])
        assert directory.resolve_host(c, "uiet", "Dr Mehra").status == "resolved"             # the fix
        assert directory.resolve_host(c, "uiet", "मेहरा").status == "resolved"                 # Hindi alias
        assert directory.resolve_host(c, "uiet", "ਮਹਿਰਾ ਜੀ").status == "resolved"               # Punjabi alias
        other = directory.resolve_host(c, "greenview", "Dr Mehra")                            # other organisation unaffected:
        assert other.status != "resolved" and "Mehra" not in [x["name"] for x in other.candidates]   # (a similar-sounding local name may be OFFERED)


def test_duplicates_in_other_spellings_are_stopped_unless_forced(seeded):
    with conn_of(seeded) as c:
        for variant in ("Dr. Naveen Agrawal", "Naveen Aggarwal", "नवीन अग्रवाल"):
            with pytest.raises(people.DuplicateHost) as e:
                people.create_host(c, "uiet", "admin_uiet", name=variant)
            assert e.value.candidates[0]["name"] == "Dr. Naveen Aggarwal"
        forced = people.create_host(c, "uiet", "admin_uiet", name="Dr. Naveen Agrawal", force=True)
        assert forced["name"] == "Dr. Naveen Agrawal"
        # the same name in ANOTHER organisation is not a duplicate
        people.create_host(c, "greenview", "admin_greenview", name="Dr. Naveen Aggarwal")


# ------------------------------------------------------------------ editing / deactivating
def test_edit_deactivate_reactivate_and_audit(seeded):
    from app import audit
    with conn_of(seeded) as c:
        hid = people.create_host(c, "uiet", "admin_uiet", name="Dr. Anil Mehra")["id"]
        people.update_host(c, "uiet", "admin_uiet", hid, {"department": "Chemistry", "aliases": ["mehra sir"]})
        people.update_host(c, "uiet", "admin_uiet", hid, {"active": False})
        assert directory.resolve_host(c, "uiet", "Mehra").status == "not_found"               # inactive people cannot be met
        assert [h["active"] for h in people.list_hosts(c, "uiet") if h["id"] == hid] == [False]
        assert hid not in [h["id"] for h in people.list_hosts(c, "uiet", include_inactive=False)]
        people.update_host(c, "uiet", "admin_uiet", hid, {"active": True})
        assert directory.resolve_host(c, "uiet", "Mehra").status == "resolved"
        feed = [f["text"] for f in reports.activity(c, "uiet", 10)]
        assert audit.verify_chain(c, "uiet")["ok"]
    assert any("removed Dr. Anil Mehra from the active directory" in t for t in feed)
    assert any("updated the details of Dr. Anil Mehra" in t for t in feed)


def test_edit_rules(seeded):
    with conn_of(seeded) as c:
        hid = people.create_host(c, "uiet", "a", name="Dr. Anil Mehra")["id"]
        with pytest.raises(people.DuplicateHost):                                              # renaming INTO a duplicate
            people.update_host(c, "uiet", "a", hid, {"name": "Prof. Sunita Verma"})
        with pytest.raises(people.HostInputError):
            people.update_host(c, "uiet", "a", hid, {"id": "x"})
        with pytest.raises(people.NotFound):
            people.update_host(c, "greenview", "a", hid, {"department": "x"})                  # someone else's person
        people.update_host(c, "uiet", "a", hid, {"name": "Dr. Anil K. Mehra"})                 # a harmless rename is fine


def test_deactivating_someone_keeps_their_old_visits(seeded):
    from app import commit
    with conn_of(seeded) as c:
        hid = directory.resolve_host(c, "uiet", "Harpreet Singh").chosen["id"]
    r = commit.commit_registration(seeded, tenant_id="uiet", actor="g", host_id=hid, idempotency_key="k",
                                   fields={"name": "A B", "phone": "9123456789", "host": "Harpreet", "purpose": "x"},
                                   now=datetime(2026, 10, 5, 11, 0, tzinfo=IST))
    with conn_of(seeded) as c:
        people.update_host(c, "uiet", "admin_uiet", hid, {"active": False})
        row = c.execute("SELECT status FROM visits WHERE id = %s", (r["visit_id"],)).fetchone()
    assert row["status"] == "checked_in"


# ------------------------------------------------------------------ guard requests
def test_requests_lifecycle(seeded):
    with conn_of(seeded) as c:
        r = people.create_request(c, "uiet", "guard_uiet", name="Dr. Anil Mehra", department="Physics", note="visitor waiting")
        assert r["existing"] is False
        again = people.create_request(c, "uiet", "guard_uiet", name="Anil Mehra")              # same person, other wording
        assert again["existing"] is True and again["id"] == r["id"]
        assert len(people.list_requests(c, "uiet")) == 1 and people.list_requests(c, "greenview") == []
        h = people.create_host(c, "uiet", "admin_uiet", name="Dr. Anil Mehra", request_id=r["id"])
        assert h["request_closed"] is True and people.list_requests(c, "uiet") == []
        assert people.list_requests(c, "uiet", "added")[0]["name"] == "Dr. Anil Mehra"
        r2 = people.create_request(c, "uiet", "guard_uiet", name="Mr. Zubin Irani")
        people.dismiss_request(c, "uiet", "admin_uiet", r2["id"])
        with pytest.raises(people.NotFound):
            people.dismiss_request(c, "uiet", "admin_uiet", r2["id"])                           # already closed


def test_cannot_request_someone_who_is_already_listed(seeded):
    with conn_of(seeded) as c, pytest.raises(people.AlreadyListed) as e:
        people.create_request(c, "uiet", "guard_uiet", name="Naveen Agrawal")
    assert e.value.candidates[0]["name"] == "Dr. Naveen Aggarwal"


# ------------------------------------------------------------------ over HTTP, including the whole story
GOOD = {"intent": "register_visitor",
        "name": {"value": "Rahul Sharma", "evidence": "Rahul Sharma"},
        "phone": {"value": "9876543210", "evidence": "98765 43210"},
        "host": {"value": "Dr Anil Mehra", "evidence": "Dr Anil Mehra"},
        "purpose": {"value": "project discussion", "evidence": "a project discussion"}}
SENT = "Rahul Sharma, 98765 43210, here to meet Dr Anil Mehra for a project discussion"


@pytest.fixture()
def api(seeded):
    with TestClient(create_app(provider=FakeProvider(lambda u: GOOD), clock=lambda: datetime(2026, 10, 5, 11, 0, tzinfo=IST))) as c:
        yield c


def login(c, user):
    return {"Authorization": "Bearer " + c.post("/api/auth/login", json={"username": user, "password": PW}).json()["token"]}


def test_the_whole_story_person_not_listed(api):
    g, a = login(api, "guard_uiet"), login(api, "admin_uiet")
    # 1. the visitor asks for someone who is not in the directory: the card refuses and says why
    run = api.post("/api/runs", json={"text": SENT}, headers=g).json()
    card = run["card"]
    assert card["host_status"] == "not_found" and card["can_confirm"] is False and card["outcome"] == "block"
    # 2. the guard asks the admin to add them
    req = api.post("/api/host-requests", json={"name": "Dr Anil Mehra", "department": "Physics", "note": "visitor waiting at gate"}, headers=g)
    assert req.status_code == 200
    # 3. the admin sees the request on the dashboard, and adds the person from it
    dash = api.get("/api/dashboard", headers=a).json()
    assert [r["name"] for r in dash["host_requests"]] == ["Dr Anil Mehra"]
    added = api.post("/api/directory/hosts", headers=a, json={"name": "Dr. Anil Mehra", "department": "Physics",
                                                              "email": "mehra@example.edu", "request_id": req.json()["id"]})
    assert added.status_code == 200 and added.json()["request_closed"] is True
    assert api.get("/api/dashboard", headers=a).json()["host_requests"] == []
    # 4. the guard re-checks the SAME card: the person is found now; nothing was retyped
    run2 = api.post(f"/api/runs/{run['run_id']}/answer", json={"action": "recheck"}, headers=g).json()
    assert run2["card"]["host_status"] == "resolved" and run2["card"]["can_confirm"] is True
    done = api.post(f"/api/runs/{run['run_id']}/answer", json={"action": "confirm"}, headers=g).json()
    assert done["result"]["status"] == "registered"
    assert api.get("/api/notifications", headers=a).json()[0]["recipient"] == "mehra@example.edu"       # the host gets told
    feed = [f["text"] for f in api.get("/api/activity?limit=20", headers=a).json()]
    assert any("asked for Dr Anil Mehra to be added" in t for t in feed) and any("was added to the directory after a guard's request" in t for t in feed)


def test_recheck_does_not_use_up_edit_rounds(api):
    g = login(api, "guard_uiet")
    run = api.post("/api/runs", json={"text": SENT}, headers=g).json()
    for _ in range(get_settings().max_edit_rounds + 2):
        run = api.post(f"/api/runs/{run['run_id']}/answer", json={"action": "recheck"}, headers=g).json()
        assert run["status"] == "awaiting"


def test_roles_and_isolation(api):
    g, a, other = login(api, "guard_uiet"), login(api, "admin_uiet"), login(api, "admin_greenview")
    body = {"name": "Dr. Anil Mehra"}
    assert api.post("/api/directory/hosts", json=body, headers=g).status_code == 403            # guards cannot add people
    assert api.get("/api/directory/hosts", headers=g).status_code == 403
    assert api.get("/api/host-requests", headers=g).status_code == 403
    hid = api.post("/api/directory/hosts", json=body, headers=a).json()["id"]
    assert api.patch(f"/api/directory/hosts/{hid}", json={"department": "x"}, headers=other).status_code == 404
    assert api.patch(f"/api/directory/hosts/{hid}", json={"department": "Physics", "active": False}, headers=a).json()["active"] is False
    assert api.post("/api/directory/hosts", json={"name": ""}, headers=a).status_code == 422
    dup = api.post("/api/directory/hosts", json={"name": "Naveen Agrawal"}, headers=a)
    assert dup.status_code == 409 and dup.json()["detail"]["code"] == "duplicate" and dup.json()["detail"]["candidates"]
    assert api.post("/api/directory/hosts", json={"name": "Naveen Agrawal", "force": True}, headers=a).status_code == 200
    listed = api.post("/api/host-requests", json={"name": "Prof Sunita Verma"}, headers=g)
    assert listed.status_code == 409 and listed.json()["detail"]["code"] == "already_listed"
    rid = api.post("/api/host-requests", json={"name": "Mr Zubin Irani"}, headers=g).json()["id"]
    assert api.post(f"/api/host-requests/{rid}/dismiss", headers=g).status_code == 403
    assert api.post(f"/api/host-requests/{rid}/dismiss", headers=other).status_code == 404
    assert api.post(f"/api/host-requests/{rid}/dismiss", headers=a).status_code == 200
