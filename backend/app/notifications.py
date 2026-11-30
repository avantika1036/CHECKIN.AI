"""Transactional notification outbox with optional SMTP delivery."""
import logging
import smtplib
import ssl
import threading
from datetime import datetime, timezone
from email.message import EmailMessage
from zoneinfo import ZoneInfo

from .config_schema import TenantConfig
from .settings import Settings

_LOG = logging.getLogger(__name__)
_MAX_ATTEMPTS = 3


def queue_message(conn, tenant_id: str, visit_id: str, *, recipient: str, subject: str, body: str,
                  event_key: str, email: bool = True) -> None:
    channel = "email" if email else "log"
    status = "waiting_for_config" if email else "logged"
    conn.execute(
        "INSERT INTO notifications (tenant_id, visit_id, channel, recipient, subject, body, status, event_key) "
        "VALUES (%s,%s,%s,%s,%s,%s,%s,%s) ON CONFLICT DO NOTHING",
        (tenant_id, visit_id, channel, recipient, subject, body, status, event_key),
    )


def queue_overstay_alerts(pool, now: datetime | None = None) -> int:
    now = now or datetime.now(timezone.utc)
    queued = 0
    with pool.connection() as conn:
        rows = conn.execute("""
            SELECT t.id AS tenant_id, t.config, v.id::text AS visit_id, v.arrived_at, v.purpose,
                   p.name AS visitor, h.name AS host
            FROM visits v
            JOIN tenants t ON t.id = v.tenant_id
            JOIN visitors p ON p.id = v.visitor_id
            JOIN hosts h ON h.id = v.host_id
            WHERE v.status = 'checked_in'
              AND NOT EXISTS (
                  SELECT 1 FROM notifications n
                  WHERE n.event_key = 'overstay:' || v.id::text
              )
            ORDER BY v.arrived_at
        """).fetchall()
        for row in rows:
            config = TenantConfig.model_validate(row["config"])
            if not config.admin_notification_email:
                continue
            minutes_inside = int((now - row["arrived_at"]).total_seconds() // 60)
            if minutes_inside < config.overstay_minutes:
                continue
            arrived_local = row["arrived_at"].astimezone(ZoneInfo(config.timezone))
            queue_message(
                conn, row["tenant_id"], row["visit_id"],
                recipient=config.admin_notification_email,
                subject=f"Overstay alert: {row['visitor']}",
                body=(f"{row['visitor']} has been checked in for {minutes_inside} minutes, "
                      f"exceeding the {config.overstay_minutes}-minute threshold. "
                      f"They are meeting {row['host']} for {row['purpose']}. "
                      f"Arrival: {arrived_local:%Y-%m-%d %H:%M %Z}."),
                event_key=f"overstay:{row['visit_id']}",
            )
            queued += 1
    return queued


def deliver_pending(pool, settings: Settings, limit: int = 20) -> int:
    if not settings.smtp_configured:
        return 0
    processed = 0
    for _ in range(limit):
        if not _deliver_one(pool, settings):
            break
        processed += 1
    return processed


def _deliver_one(pool, settings: Settings) -> bool:
    with pool.connection() as conn:
        row = conn.execute("""
            SELECT id::text AS id, recipient, subject, body, attempts
            FROM notifications
            WHERE channel = 'email'
              AND status IN ('queued', 'waiting_for_config')
              AND next_attempt_at <= now()
            ORDER BY created_at
            LIMIT 1
            FOR UPDATE SKIP LOCKED
        """).fetchone()
        if not row:
            return False

        attempts = row["attempts"] + 1
        try:
            _send_email(settings, row["recipient"], row["subject"], row["body"])
        except (OSError, smtplib.SMTPException, ssl.SSLError, ValueError) as exc:
            status = "failed" if attempts >= _MAX_ATTEMPTS else "queued"
            retry_seconds = min(60 * (2 ** (attempts - 1)), 900)
            conn.execute(
                "UPDATE notifications SET status = %s, attempts = %s, last_error = %s, "
                "next_attempt_at = now() + (%s * interval '1 second') WHERE id = %s",
                (status, attempts, str(exc)[:500], retry_seconds, row["id"]),
            )
        else:
            conn.execute(
                "UPDATE notifications SET status = 'sent', attempts = %s, sent_at = now(), "
                "last_error = NULL WHERE id = %s",
                (attempts, row["id"]),
            )
        return True


def _send_email(settings: Settings, recipient: str, subject: str, body: str) -> None:
    message = EmailMessage()
    message["From"] = settings.smtp_from
    message["To"] = recipient
    message["Subject"] = subject
    message.set_content(body)

    if settings.smtp_use_ssl:
        with smtplib.SMTP_SSL(settings.smtp_host, settings.smtp_port,
                              timeout=settings.smtp_timeout_seconds,
                              context=ssl.create_default_context()) as server:
            _authenticate(server, settings)
            refused = server.send_message(message)
    else:
        with smtplib.SMTP(settings.smtp_host, settings.smtp_port,
                          timeout=settings.smtp_timeout_seconds) as server:
            if settings.smtp_starttls:
                server.starttls(context=ssl.create_default_context())
            _authenticate(server, settings)
            refused = server.send_message(message)
    if refused:
        raise smtplib.SMTPRecipientsRefused(refused)


def _authenticate(server, settings: Settings) -> None:
    if settings.smtp_username:
        server.login(settings.smtp_username, settings.smtp_password)


def run_worker(pool, settings: Settings, stop: threading.Event) -> None:
    while not stop.is_set():
        try:
            queue_overstay_alerts(pool)
            deliver_pending(pool, settings, limit=5)
        except Exception:
            _LOG.exception("Notification outbox worker failed")
        stop.wait(max(1, settings.notification_poll_seconds))
