"""Everything the dashboards show: counters, lists, the activity feed, CSV export, rules in plain words.

All plain SQL + small Python helpers. Read-only: nothing in here changes data.
Two conventions to remember:
  * "today" means today IN THE ORGANISATION'S TIME ZONE (a visit at 23:50 India time is still "today"
    even though it is already tomorrow in UTC);
  * every query filters by tenant_id, so one organisation can never see another's numbers.
"""
import csv
import io
from datetime import datetime, time, timedelta
from zoneinfo import ZoneInfo

from .config_schema import (BlacklistRule, EnumRule, HostMustExistRule, PurposeTriggerRule, RegexRule,
                            TenantConfig, TimeWindowRule)

OPEN_STATUSES = ("checked_in", "pending_approval")
DECISION_WINDOW_MINUTES = 15       # how long an approval/rejection stays on the guard's screen as an alert


# ------------------------------------------------------------------ time helpers
def day_start(now: datetime, tz_name: str, days_back: int = 0) -> datetime:
    tz = ZoneInfo(tz_name)
    local = now.astimezone(tz).date() - timedelta(days=days_back)
    return datetime.combine(local, time.min, tzinfo=tz)


def period_start(now: datetime, tz_name: str, period: str) -> datetime | None:
    if period == "all":
        return None
    return day_start(now, tz_name, 6 if period == "7d" else 0)


def mask_phone(phone: str | None) -> str | None:
    """+919876543210 -> +91 ••••• ••210 (the guard sees enough to recognise it, not to copy it)."""
    if not phone or len(phone) < 6:
        return phone
    return phone[:3] + " ••••• ••" + phone[-3:]


# ------------------------------------------------------------------ visits list
_LIST_SQL = """
SELECT vi.id::text AS id, v.name AS visitor, v.phone, h.name AS host, vi.purpose, vi.status,
       vi.arrived_at, vi.checked_out_at, vi.warnings, vi.decided_by, vi.decided_at,
       GREATEST(EXTRACT(EPOCH FROM (COALESCE(vi.checked_out_at, %(now)s) - vi.arrived_at)) / 60, 0)::int AS minutes
FROM visits vi
JOIN visitors v ON v.id = vi.visitor_id
JOIN hosts h ON h.id = vi.host_id
WHERE vi.tenant_id = %(t)s
  AND (%(since)s::timestamptz IS NULL OR vi.arrived_at >= %(since)s OR vi.status IN ('checked_in', 'pending_approval'))
  AND (%(status)s::text IS NULL OR vi.status = %(status)s)
ORDER BY vi.arrived_at DESC
LIMIT %(limit)s
"""
# Note the OR: someone who arrived yesterday and is STILL inside must show up under "today".


def _finish_rows(rows: list[dict], overstay_minutes: int, hide_phone: bool) -> list[dict]:
    for r in rows:
        r["overstay"] = r["status"] == "checked_in" and r["minutes"] >= overstay_minutes
        if hide_phone:
            r["phone"] = mask_phone(r["phone"])
    return rows


def list_visits(conn, tenant_id: str, config: TenantConfig, now: datetime, *, period: str = "today",
                status: str | None = None, limit: int = 200, hide_phone: bool = False) -> list[dict]:
    rows = conn.execute(_LIST_SQL, {"t": tenant_id, "now": now, "status": status, "limit": limit,
                                    "since": period_start(now, config.timezone, period)}).fetchall()
    return _finish_rows(rows, config.overstay_minutes, hide_phone)


# ------------------------------------------------------------------ dashboard
def dashboard(conn, tenant_id: str, config: TenantConfig, now: datetime, *, is_admin: bool) -> dict:
    start = day_start(now, config.timezone)
    p = {"t": tenant_id, "start": start, "tz": config.timezone, "now": now}

    c = conn.execute("""
        SELECT count(*) FILTER (WHERE vi.arrived_at >= %(start)s)                                  AS registered_today,
               count(*) FILTER (WHERE vi.status = 'checked_in')                                    AS inside_now,
               count(*) FILTER (WHERE vi.status = 'pending_approval')                              AS pending,
               count(*) FILTER (WHERE vi.status IN ('checked_out', 'auto_closed')
                                  AND vi.checked_out_at >= %(start)s)                              AS left_today,
               count(*) FILTER (WHERE vi.status = 'rejected' AND vi.decided_at >= %(start)s)       AS rejected_today,
               count(*) FILTER (WHERE vi.arrived_at >= %(start)s AND v.created_at < %(start)s)     AS returning_today,
               avg(EXTRACT(EPOCH FROM (vi.checked_out_at - vi.arrived_at)) / 60)
                   FILTER (WHERE vi.status = 'checked_out' AND vi.checked_out_at >= %(start)s)     AS avg_minutes
        FROM visits vi JOIN visitors v ON v.id = vi.visitor_id
        WHERE vi.tenant_id = %(t)s""", p).fetchone()

    blocked = conn.execute("""
        SELECT count(DISTINCT COALESCE(payload->>'run_id', seq::text)) AS n FROM audit_log
        WHERE tenant_id = %(t)s AND event_type IN ('proposal.blocked', 'commit.refused') AND ts >= %(start)s""", p).fetchone()

    hours = {r["hour"]: r["n"] for r in conn.execute("""
        SELECT EXTRACT(HOUR FROM arrived_at AT TIME ZONE %(tz)s)::int AS hour, count(*) AS n
        FROM visits WHERE tenant_id = %(t)s AND arrived_at >= %(start)s GROUP BY 1""", p).fetchall()}

    top_hosts = conn.execute("""
        SELECT h.name, count(*) AS n FROM visits vi JOIN hosts h ON h.id = vi.host_id
        WHERE vi.tenant_id = %(t)s AND vi.arrived_at >= %(start)s GROUP BY h.name ORDER BY n DESC, h.name LIMIT 5""", p).fetchall()

    rows = conn.execute(_LIST_SQL, {"t": tenant_id, "now": now, "status": None, "limit": 300, "since": start}).fetchall()
    rows = _finish_rows(rows, config.overstay_minutes, hide_phone=not is_admin)
    inside = sorted((r for r in rows if r["status"] == "checked_in"), key=lambda r: r["arrived_at"])
    pending = sorted((r for r in rows if r["status"] == "pending_approval"), key=lambda r: r["arrived_at"])

    out = {
        "generated_at": now,
        "timezone": config.timezone,
        "overstay_minutes": config.overstay_minutes,
        "today": {
            "registered": c["registered_today"], "inside": c["inside_now"], "pending": c["pending"],
            "left": c["left_today"], "rejected": c["rejected_today"], "returning": c["returning_today"],
            "blocked_attempts": blocked["n"],
            "avg_minutes": round(c["avg_minutes"]) if c["avg_minutes"] is not None else None,
        },
        "inside": inside,
        "pending": pending,
        "overstaying": [r for r in inside if r["overstay"]],
        "recent": rows[:8],
        # Admin decisions in the last 15 minutes: the guard's screen shows them as big "let in / do not admit" alerts.
        "decisions": [
            {"id": r["id"], "visitor": r["visitor"], "host": r["host"], "status": r["status"],
             "decided_by": r["decided_by"], "decided_at": r["decided_at"]}
            for r in sorted((r for r in rows if r["decided_by"] and r["status"] in ("checked_in", "rejected")
                             and r["decided_at"] and now - r["decided_at"] <= timedelta(minutes=DECISION_WINDOW_MINUTES)),
                            key=lambda r: r["decided_at"], reverse=True)],
        "hourly": [{"hour": h, "count": hours.get(h, 0)} for h in range(24)],
        "top_hosts": top_hosts,
    }
    if is_admin:
        out["host_requests"] = conn.execute(
            "SELECT id::text AS id, name, department, note, requested_by, created_at FROM host_requests "
            "WHERE tenant_id = %s AND status = 'open' ORDER BY created_at LIMIT 20", (tenant_id,)).fetchall()
        out["blocked_recent"] = [
            {"ts": r["ts"], "name": (r["payload"].get("fields") or {}).get("name"),
             "reasons": r["payload"].get("reasons") or r["payload"].get("messages") or []}
            for r in conn.execute("""
                SELECT ts, payload FROM audit_log WHERE tenant_id = %(t)s
                AND event_type IN ('proposal.blocked', 'commit.refused') AND ts >= %(start)s
                ORDER BY seq DESC LIMIT 5""", p).fetchall()]
    return out


# ------------------------------------------------------------------ activity feed (audit log in plain English)
def describe_event(r: dict) -> dict:
    """Turn one audit row into a sentence a person can read. `level`: info | warn | alert | muted."""
    e, who, pl = r["event_type"], r["actor"], r["payload"] or {}
    name = r.get("visitor_name") or (pl.get("fields") or {}).get("name") or "someone"
    host = r.get("host_name") or (pl.get("fields") or {}).get("host") or "a host"
    if e == "visit.registered":
        waiting = pl.get("status") == "pending_approval"
        return {"level": "warn" if waiting else "info",
                "text": f"{who} registered {name} to meet {host}" + (" - waiting for approval" if waiting else "")}
    if e == "visit.approved":
        return {"level": "info", "text": f"{who} approved {name}'s visit"}
    if e == "visit.rejected":
        return {"level": "warn", "text": f"{who} rejected {name}'s visit"}
    if e == "visit.checked_out":
        return {"level": "muted", "text": f"{who} checked {name} out"}
    if e == "visits.auto_closed":
        return {"level": "muted", "text": f"{who} closed {len(pl.get('visit_ids', []))} visit(s) still marked inside"}
    if e == "proposal.blocked":
        return {"level": "alert", "text": f"Blocked: {name} - {'; '.join(pl.get('reasons') or ['rule failed'])}"}
    if e == "commit.refused":
        return {"level": "alert", "text": f"Refused at save for {name} - {'; '.join(pl.get('messages') or [])}"}
    if e == "host.added":
        return {"level": "info", "text": f"{who} added {pl.get('name', 'a person')} to the directory"}
    if e == "host.updated":
        return {"level": "info", "text": f"{who} updated the details of {pl.get('name', 'a person')}"}
    if e in ("host.deactivated", "host.reactivated"):
        return {"level": "warn", "text": f"{who} {'removed' if e == 'host.deactivated' else 'restored'} {pl.get('name', 'a person')} "
                                          f"{'from' if e == 'host.deactivated' else 'in'} the active directory"}
    if e == "host_request.created":
        return {"level": "warn", "text": f"{who} asked for {pl.get('name', 'someone')} to be added to the directory"}
    if e == "host_request.added":
        return {"level": "info", "text": f"{pl.get('name', 'A person')} was added to the directory after a guard's request"}
    if e == "host_request.dismissed":
        return {"level": "muted", "text": f"{who} dismissed the request to add {pl.get('name', 'someone')}"}
    if e == "run.cancelled":
        return {"level": "muted", "text": f"{who} cancelled a registration for {name}"}
    if e == "run.expired":
        return {"level": "muted", "text": f"A registration for {name} timed out unanswered"}
    return {"level": "muted", "text": f"{who}: {e}"}


def activity(conn, tenant_id: str, limit: int = 40) -> list[dict]:
    rows = conn.execute("""
        SELECT a.seq, a.ts, a.actor, a.event_type, a.payload, v.name AS visitor_name, h.name AS host_name
        FROM audit_log a
        LEFT JOIN visits vi ON vi.id::text = a.payload->>'visit_id' AND vi.tenant_id = a.tenant_id
        LEFT JOIN visitors v ON v.id = vi.visitor_id
        LEFT JOIN hosts h ON h.id = COALESCE(vi.host_id, NULLIF(a.payload->>'host_id', '')::uuid)
        WHERE a.tenant_id = %s ORDER BY a.seq DESC LIMIT %s""", (tenant_id, limit)).fetchall()
    return [{"seq": r["seq"], "ts": r["ts"], "actor": r["actor"], "event_type": r["event_type"], **describe_event(r)}
            for r in rows]


# ------------------------------------------------------------------ CSV export
def csv_safe(cell) -> str:
    """Spreadsheets run text that starts with = + - @ as a FORMULA. A visitor could type '=HYPERLINK(...)' as their
    purpose; prefixing an apostrophe makes Excel treat it as plain text (a well-known 'CSV injection' attack)."""
    text = "" if cell is None else str(cell)
    return "'" + text if text[:1] in ("=", "+", "-", "@", "\t", "\r") else text


def visits_csv(rows: list[dict], tz_name: str) -> str:
    tz = ZoneInfo(tz_name)
    fmt = lambda d: d.astimezone(tz).strftime("%Y-%m-%d %H:%M") if d else ""
    buf = io.StringIO()
    w = csv.writer(buf)
    w.writerow(["visit_id", "visitor", "phone", "meeting", "purpose", "status", "arrived", "left", "minutes", "warnings"])
    for r in rows:
        w.writerow([r["id"], *map(csv_safe, (r["visitor"], r["phone"], r["host"], r["purpose"], r["status"])),
                    fmt(r["arrived_at"]), fmt(r["checked_out_at"]), r["minutes"], csv_safe("; ".join(r["warnings"] or []))])
    return buf.getvalue()


# ------------------------------------------------------------------ rules in plain words
_SEVERITY = {"block": "are refused", "needs_approval": "need admin approval", "warn": "show a warning"}


def describe_rule(rule) -> str:
    what = _SEVERITY[rule.severity]
    if isinstance(rule, TimeWindowRule):
        return f"Arrivals outside {rule.start}-{rule.end} {what}."
    if isinstance(rule, BlacklistRule):
        return f"Visitors whose phone is on the blacklist {what}."
    if isinstance(rule, HostMustExistRule):
        return f"If the person to meet cannot be identified clearly, registrations {what}."
    if isinstance(rule, PurposeTriggerRule):
        return f"Visits whose purpose mentions {', '.join(rule.keywords)} {what}."
    if isinstance(rule, RegexRule):
        return f"A {rule.field} that does not look valid ({rule.pattern}) {what}."
    if isinstance(rule, EnumRule):
        return f"A {rule.field} other than {', '.join(rule.allowed)} {what}."
    return rule.message


def describe_config(config: TenantConfig) -> dict:
    return {
        "display_name": config.display_name, "timezone": config.timezone, "host_label": config.host_label,
        "admin_notification_email": config.admin_notification_email,
        "required_fields": config.required_fields, "autoclose_time": config.autoclose_time,
        "overstay_minutes": config.overstay_minutes,
        "rules": [{**r.model_dump(mode="json"), "plain": describe_rule(r)} for r in config.rules],
    }
