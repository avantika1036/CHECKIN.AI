"""The directory of people who can be visited (staff, residents) - managed by admins, requested by guards.

Rules of the road:
  * people are never DELETED (old visits point at them); they are deactivated;
  * adding someone who already exists in another spelling (Agrawal / Aggarwal / अग्रवाल) is stopped and the
    admin is shown the existing person - unless they confirm it is really someone else (force);
  * every change is written to the audit log in the same transaction.
"""
import re

from . import audit
from .indic import NAME_SOUNDS_OK, name_sound_similarity
from .textnorm import norm_text

_EMAIL = re.compile(r"^[^@\s]+@[^@\s]+\.[^@\s]+$")


class HostInputError(ValueError):
    pass


class NotFound(Exception):
    pass


class DuplicateHost(Exception):
    def __init__(self, candidates: list[dict]):
        super().__init__("a person with this name already exists")
        self.candidates = candidates


class AlreadyListed(DuplicateHost):
    pass


def clean_host_input(name, department=None, email=None, aliases=None) -> dict:
    name = (name or "").strip()
    if not 2 <= len(name) <= 100 or not re.search(r"[^\W\d_]", name):
        raise HostInputError("Name must be 2-100 characters and contain letters.")
    department = (department or "").strip()[:60] or None
    email = (email or "").strip() or None
    if email and (len(email) > 120 or not _EMAIL.match(email)):
        raise HostInputError("That email address does not look right.")
    seen, clean_aliases = set(), []
    for a in aliases or []:
        a = (a or "").strip()
        if not a:
            continue
        if len(a) > 60:
            raise HostInputError("Each alias must be at most 60 characters.")
        if norm_text(a) not in seen:
            seen.add(norm_text(a)); clean_aliases.append(a)
    if len(clean_aliases) > 10:
        raise HostInputError("At most 10 aliases.")
    return {"name": name, "department": department, "email": email, "aliases": clean_aliases}


def find_similar_hosts(conn, tenant_id: str, name: str, exclude_id: str | None = None,
                       active_only: bool = False) -> list[dict]:
    """People whose name SOUNDS the same as `name` (any script). Used to stop duplicates."""
    out = []
    for r in conn.execute("SELECT id::text AS id, name, department, active FROM hosts WHERE tenant_id = %s",
                          (tenant_id,)).fetchall():
        if r["id"] == exclude_id or (active_only and not r["active"]):
            continue
        if name_sound_similarity(name, r["name"]) >= NAME_SOUNDS_OK:
            out.append(r)
    return out


def list_hosts(conn, tenant_id: str, include_inactive: bool = True) -> list[dict]:
    return conn.execute(
        "SELECT h.id::text AS id, h.name, h.department, h.email, h.aliases, h.active, "
        "(SELECT count(*) FROM visits v WHERE v.host_id = h.id) AS visit_count "
        "FROM hosts h WHERE h.tenant_id = %s AND (h.active OR %s) ORDER BY h.active DESC, h.name",
        (tenant_id, include_inactive)).fetchall()


def create_host(conn, tenant_id: str, actor: str, *, name, department=None, email=None, aliases=None,
                force: bool = False, request_id: str | None = None) -> dict:
    data = clean_host_input(name, department, email, aliases)
    similar = find_similar_hosts(conn, tenant_id, data["name"])
    if similar and not force:
        raise DuplicateHost(similar)
    host = conn.execute(
        "INSERT INTO hosts (tenant_id, name, department, email, aliases) VALUES (%s,%s,%s,%s,%s) "
        "RETURNING id::text AS id, name, department, email, aliases, active",
        (tenant_id, data["name"], data["department"], data["email"], data["aliases"])).fetchone()
    closed = None
    if request_id:
        closed = conn.execute(
            "UPDATE host_requests SET status = 'added', host_id = %s, resolved_by = %s, resolved_at = now() "
            "WHERE id = %s AND tenant_id = %s AND status = 'open' RETURNING id::text AS id",
            (host["id"], actor, request_id, tenant_id)).fetchone()
        if closed:
            audit.append(conn, tenant_id, actor, "host_request.added", {"request_id": request_id, "host_id": host["id"], "name": data["name"]})
    audit.append(conn, tenant_id, actor, "host.added", {"host_id": host["id"], "name": data["name"], "department": data["department"],
                                                        "aliases": data["aliases"], "forced": bool(similar), "request_id": request_id})
    return {**host, "request_closed": bool(closed), "visit_count": 0}


def update_host(conn, tenant_id: str, actor: str, host_id: str, changes: dict, *, force: bool = False) -> dict:
    cur = conn.execute("SELECT id::text AS id, name, department, email, aliases, active FROM hosts "
                       "WHERE id = %s AND tenant_id = %s", (host_id, tenant_id)).fetchone()
    if not cur:
        raise NotFound(host_id)
    unknown = set(changes) - {"name", "department", "email", "aliases", "active"}
    if unknown:
        raise HostInputError(f"Cannot change: {', '.join(sorted(unknown))}")
    merged = {**cur, **{k: v for k, v in changes.items() if k != "active"}}
    data = clean_host_input(merged["name"], merged["department"], merged["email"], merged["aliases"])
    if "name" in changes and data["name"] != cur["name"]:
        similar = find_similar_hosts(conn, tenant_id, data["name"], exclude_id=host_id)
        if similar and not force:
            raise DuplicateHost(similar)
    active = bool(changes["active"]) if "active" in changes else cur["active"]
    row = conn.execute(
        "UPDATE hosts SET name = %s, department = %s, email = %s, aliases = %s, active = %s "
        "WHERE id = %s AND tenant_id = %s RETURNING id::text AS id, name, department, email, aliases, active",
        (data["name"], data["department"], data["email"], data["aliases"], active, host_id, tenant_id)).fetchone()
    changed = {k: {"from": cur[k], "to": row[k]} for k in ("name", "department", "email", "aliases") if cur[k] != row[k]}
    if changed:
        audit.append(conn, tenant_id, actor, "host.updated", {"host_id": host_id, "name": row["name"], "changed": changed})
    if active != cur["active"]:
        audit.append(conn, tenant_id, actor, "host.reactivated" if active else "host.deactivated",
                     {"host_id": host_id, "name": row["name"]})
    return row


# ------------------------------------------------------------------ guard requests
def create_request(conn, tenant_id: str, actor: str, *, name, department=None, note=None) -> dict:
    data = clean_host_input(name, department)
    listed = find_similar_hosts(conn, tenant_id, data["name"], active_only=True)
    if listed:
        raise AlreadyListed(listed)                       # they exist: pick them from the list instead
    for r in conn.execute("SELECT id::text AS id, name, department, note, requested_by, created_at FROM host_requests "
                          "WHERE tenant_id = %s AND status = 'open'", (tenant_id,)).fetchall():
        if name_sound_similarity(data["name"], r["name"]) >= NAME_SOUNDS_OK:
            return {**r, "existing": True}                # already asked: do not create a second request
    row = conn.execute(
        "INSERT INTO host_requests (tenant_id, name, department, note, requested_by) VALUES (%s,%s,%s,%s,%s) "
        "RETURNING id::text AS id, name, department, note, requested_by, created_at",
        (tenant_id, data["name"], data["department"], (note or "").strip()[:300] or None, actor)).fetchone()
    audit.append(conn, tenant_id, actor, "host_request.created", {"request_id": row["id"], "name": data["name"]})
    return {**row, "existing": False}


def list_requests(conn, tenant_id: str, status: str = "open") -> list[dict]:
    return conn.execute(
        "SELECT id::text AS id, name, department, note, requested_by, status, created_at FROM host_requests "
        "WHERE tenant_id = %s AND status = %s ORDER BY created_at", (tenant_id, status)).fetchall()


def dismiss_request(conn, tenant_id: str, actor: str, request_id: str) -> dict:
    row = conn.execute(
        "UPDATE host_requests SET status = 'dismissed', resolved_by = %s, resolved_at = now() "
        "WHERE id = %s AND tenant_id = %s AND status = 'open' RETURNING id::text AS id, name",
        (actor, request_id, tenant_id)).fetchone()
    if not row:
        raise NotFound(request_id)
    audit.append(conn, tenant_id, actor, "host_request.dismissed", {"request_id": request_id, "name": row["name"]})
    return row
