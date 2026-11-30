from datetime import datetime, timedelta, timezone
from uuid import uuid4
from zoneinfo import ZoneInfo

from app import commit, directory, notifications, organization
from app.config_schema import TenantConfig
from app.settings import Settings
from app.verify import load_config

IST = ZoneInfo("Asia/Kolkata")
DAY = datetime(2026, 10, 5, 11, 0, tzinfo=IST)
FIELDS = {"name": "Maya Chen", "phone": "98765 43210", "host": "Naveen Aggarwal", "purpose": "project review"}


def set_admin_email(pool, *, overstay_minutes=180):
    with pool.connection() as conn:
        old, _ = load_config(conn, "uiet")
        values = old.model_dump(mode="json")
        values.update(admin_notification_email="admin@example.edu", overstay_minutes=overstay_minutes)
        organization.update_profile(conn, "uiet", "admin_uiet", TenantConfig.model_validate(values))


def register(pool, *, purpose, key):
    with pool.connection() as conn:
        host_id = directory.resolve_host(conn, "uiet", "Naveen Aggarwal").chosen["id"]
    return commit.commit_registration(pool, tenant_id="uiet", actor="guard_uiet",
                                      fields={**FIELDS, "purpose": purpose}, host_id=host_id,
                                      idempotency_key=key, now=DAY)


def test_pending_approval_queues_one_admin_email(seeded):
    set_admin_email(seeded)
    result = register(seeded, purpose="vendor demo", key="approval-email")
    assert result["status"] == "pending_approval"
    with seeded.connection() as conn:
        row = conn.execute("SELECT channel, recipient, status, event_key FROM notifications").fetchone()
    assert row == {"channel": "email", "recipient": "admin@example.edu",
                   "status": "waiting_for_config", "event_key": f"approval:{result['visit_id']}"}


def test_overstay_alert_is_queued_only_once(seeded):
    set_admin_email(seeded, overstay_minutes=30)
    now = datetime.now(timezone.utc)
    with seeded.connection() as conn:
        host_id = conn.execute("SELECT id FROM hosts WHERE tenant_id = 'uiet' LIMIT 1").fetchone()["id"]
        visitor_id = conn.execute(
            "INSERT INTO visitors (tenant_id, name) VALUES ('uiet', 'Long Stay Guest') RETURNING id"
        ).fetchone()["id"]
        visit_id = conn.execute(
            "INSERT INTO visits (tenant_id, visitor_id, host_id, purpose, status, arrived_at, idempotency_key, "
            "config_version, created_by) VALUES ('uiet', %s, %s, 'meeting', 'checked_in', %s, %s, 2, 'guard_uiet') "
            "RETURNING id::text AS id",
            (visitor_id, host_id, now - timedelta(minutes=45), str(uuid4())),
        ).fetchone()["id"]

    assert notifications.queue_overstay_alerts(seeded, now=now) == 1
    assert notifications.queue_overstay_alerts(seeded, now=now) == 0
    with seeded.connection() as conn:
        row = conn.execute("SELECT channel, recipient, status, event_key FROM notifications").fetchone()
    assert row == {"channel": "email", "recipient": "admin@example.edu",
                   "status": "waiting_for_config", "event_key": f"overstay:{visit_id}"}


def test_smtp_delivery_is_mocked_and_marks_outbox_sent(seeded, monkeypatch):
    register(seeded, purpose="project review", key="host-arrival-email")
    sent = []

    class FakeSMTP:
        def __init__(self, host, port, timeout):
            assert (host, port, timeout) == ("smtp.example.test", 587, 10)

        def __enter__(self):
            return self

        def __exit__(self, *args):
            return False

        def starttls(self, context):
            assert context is not None

        def send_message(self, message):
            sent.append(message)
            return {}

    monkeypatch.setattr(notifications.smtplib, "SMTP", FakeSMTP)
    smtp = Settings(_env_file=None, smtp_host="smtp.example.test", smtp_port=587,
                    smtp_from="visits@example.edu", smtp_starttls=True, smtp_use_ssl=False)
    assert notifications.deliver_pending(seeded, smtp) == 1
    assert notifications.deliver_pending(seeded, smtp) == 0
    assert len(sent) == 1 and sent[0]["To"] == "naveen@example.edu"
    with seeded.connection() as conn:
        row = conn.execute("SELECT status, attempts, sent_at, last_error FROM notifications").fetchone()
    assert row["status"] == "sent" and row["attempts"] == 1 and row["sent_at"] is not None
    assert row["last_error"] is None
