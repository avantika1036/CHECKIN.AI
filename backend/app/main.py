"""Stage 4: the web API (FastAPI). Thin on purpose - every decision lives in the modules below it.

Auth: log in once, get a signed token (JWT), send it as `Authorization: Bearer <token>`.
The token carries the user's organisation (tenant) and role, so every query is scoped to it.
"""
import threading
import uuid
from contextlib import asynccontextmanager
from datetime import datetime, timezone
from typing import Literal

import jwt
from fastapi import Depends, FastAPI, HTTPException, Query, Response
from fastapi.security import HTTPAuthorizationCredentials, HTTPBearer
from fastapi.middleware.cors import CORSMiddleware
from langgraph.checkpoint.postgres import PostgresSaver
from pydantic import BaseModel, Field

from . import audit, commit, notifications as notification_service, organization, people, reports
from .config_schema import TenantConfig
from .db import make_pool, migrate
from .graph import build_graph, resume_run, run_state, start_run
from .llm.factory import build_ollama_provider
from .seed import seed
from .security import create_token, decode_token, hash_password, verify_password
from .settings import get_settings
from .verify import load_config

_DUMMY_HASH = hash_password("not-a-real-password")      # so unknown usernames cost the same time as wrong passwords
_UNSET = object()
# Declares "Bearer token" security to FastAPI: Swagger (/docs) then shows an Authorize button, and sends the
# header on every call for you. (Before, the token was a plain header field you had to fill in per request.)
bearer = HTTPBearer(auto_error=False, description="Paste the token from /api/auth/login (without the word Bearer).")


class LoginIn(BaseModel):
    username: str
    password: str


class RunIn(BaseModel):
    text: str | None = Field(default=None, max_length=600)
    fields: dict | None = None                           # present => plain form (no AI)
    extractor: Literal["default", "ollama"] = "default"


class AnswerIn(BaseModel):
    action: str                                          # confirm | edit | add_text | cancel
    fields: dict | None = None
    host_id: str | None = None
    link_visitor_id: str | None = None
    text: str | None = Field(default=None, max_length=600)
    visit_id: str | None = None


class DecisionIn(BaseModel):
    approve: bool


class HostIn(BaseModel):
    name: str = Field(max_length=100)
    department: str | None = Field(default=None, max_length=60)
    email: str | None = Field(default=None, max_length=120)
    aliases: list[str] = Field(default_factory=list, max_length=10)
    force: bool = False                                  # "yes, this really is a different person"
    request_id: str | None = None                        # close a guard's request while adding


class HostPatch(BaseModel):
    name: str | None = Field(default=None, max_length=100)
    department: str | None = Field(default=None, max_length=60)
    email: str | None = Field(default=None, max_length=120)
    aliases: list[str] | None = Field(default=None, max_length=10)
    active: bool | None = None
    force: bool = False


class HostRequestIn(BaseModel):
    name: str = Field(max_length=100)
    department: str | None = Field(default=None, max_length=60)
    note: str | None = Field(default=None, max_length=300)


def default_provider():
    from .llm.factory import build_provider
    return build_provider(get_settings())            # None when no key is configured -> plain-form mode


def create_app(provider=_UNSET, clock=None, ollama_provider=_UNSET) -> FastAPI:
    settings = get_settings()
    llm = default_provider() if provider is _UNSET else provider
    local_llm = build_ollama_provider(settings) if ollama_provider is _UNSET else ollama_provider
    ai_configured = llm is not None

    @asynccontextmanager
    async def lifespan(app: FastAPI):
        pool, cp_pool = make_pool(), make_pool(autocommit=True)
        pool.open(); cp_pool.open()
        migrate(pool)
        if settings.auto_seed:
            seed(pool)                           # safe to repeat: only adds what is missing
        saver = PostgresSaver(cp_pool)
        saver.setup()
        app.state.pool = pool
        kwargs = {"clock": clock} if clock else {}
        app.state.graph = build_graph(pool, saver, llm, settings, ollama_provider=local_llm, **kwargs)
        stop_worker = threading.Event()
        worker = threading.Thread(target=notification_service.run_worker, args=(pool, settings, stop_worker),
                                  name="notification-outbox", daemon=True)
        worker.start()
        try:
            yield
        finally:
            stop_worker.set()
            worker.join(timeout=settings.smtp_timeout_seconds * 5 + 5)
            try:
                close_local = getattr(local_llm, "close", None)
                if callable(close_local):
                    close_local()
            finally:
                pool.close(); cp_pool.close()

    app = FastAPI(title="checkIn.ai", lifespan=lifespan)
    app.add_middleware(CORSMiddleware, allow_origins=settings.cors_origins.split(","),
                       allow_methods=["*"], allow_headers=["*"])

    # ------------------------------------------------------------- auth helpers
    def current_user(creds: HTTPAuthorizationCredentials | None = Depends(bearer)) -> dict:
        if creds is None:
            raise HTTPException(401, "missing token")
        try:
            claims = decode_token(creds.credentials)
        except jwt.InvalidTokenError:
            raise HTTPException(401, "invalid or expired token")
        return {"username": claims["sub"], "tenant": claims["tenant"], "role": claims["role"]}

    def admin_only(user: dict = Depends(current_user)) -> dict:
        if user["role"] != "admin":
            raise HTTPException(403, "admin only")
        return user

    def own_run(run_id: str, user: dict) -> dict:
        state = run_state(app.state.graph, run_id)
        if state["tenant_id"] != user["tenant"]:         # also covers 'no such run' -> same 404, no leaking
            raise HTTPException(404, "no such run")
        return state

    def public(state: dict) -> dict:
        return {k: v for k, v in state.items() if k != "tenant_id"}

    # ------------------------------------------------------------- endpoints
    @app.get("/api/health")
    def health():
        with app.state.pool.connection() as c:
            c.execute("SELECT 1")
        return {"ok": True, "ai_configured": ai_configured, "ai_model": getattr(llm, "name", None)}

    @app.post("/api/auth/login")
    def login(body: LoginIn):
        with app.state.pool.connection() as c:
            u = c.execute("SELECT username, password_hash, role, tenant_id FROM users WHERE username = %s",
                          (body.username,)).fetchone()
            ok = verify_password(body.password, u["password_hash"] if u else _DUMMY_HASH)
            if not (u and ok):
                raise HTTPException(401, "wrong username or password")
            cfg, _ = load_config(c, u["tenant_id"])
        return {"token": create_token(u["username"], u["tenant_id"], u["role"]), "role": u["role"],
                "tenant": u["tenant_id"], "display_name": cfg.display_name, "host_label": cfg.host_label,
                "username": u["username"]}

    @app.get("/api/me")
    def me(user: dict = Depends(current_user)):
        return user

    @app.post("/api/runs")
    def new_run(body: RunIn, user: dict = Depends(current_user)):
        if not (body.text or body.fields):
            raise HTTPException(422, "send either 'text' or 'fields'")
        initial = {"tenant_id": user["tenant"], "actor": user["username"]}
        if body.fields is not None:
            initial.update(mode="form", fields=body.fields)
        else:
            initial.update(mode="text", text=body.text.strip(), extractor=body.extractor)
        return public(start_run(app.state.graph, str(uuid.uuid4()), initial))

    @app.get("/api/runs/{run_id}")
    def get_run(run_id: str, user: dict = Depends(current_user)):
        return public(own_run(run_id, user))

    @app.post("/api/runs/{run_id}/answer")
    def answer(run_id: str, body: AnswerIn, user: dict = Depends(current_user)):
        own_run(run_id, user)
        return public(resume_run(app.state.graph, run_id, body.model_dump(exclude_none=True)))

    @app.get("/api/hosts")
    def hosts(user: dict = Depends(current_user)):
        with app.state.pool.connection() as c:
            return c.execute("SELECT id::text AS id, name, department FROM hosts "
                             "WHERE tenant_id = %s AND active ORDER BY name", (user["tenant"],)).fetchall()

    def now() -> datetime:
        return clock() if clock else datetime.now(timezone.utc)

    def tenant_config(user: dict):
        with app.state.pool.connection() as c:
            return load_config(c, user["tenant"])[0]

    def config_payload(config: TenantConfig) -> dict:
        return {**reports.describe_config(config), "email_delivery_configured": settings.smtp_configured}

    @app.get("/api/dashboard")
    def dashboard(user: dict = Depends(current_user)):
        """Counters and lists for the dashboards. Guards get the same numbers with phone numbers masked."""
        cfg = tenant_config(user)
        with app.state.pool.connection() as c:
            return reports.dashboard(c, user["tenant"], cfg, now(), is_admin=user["role"] == "admin")

    @app.get("/api/visits")
    def visits(status: str | None = None, period: str = Query("today", pattern="^(today|7d|all)$"),
               limit: int = Query(200, le=500), user: dict = Depends(current_user)):
        cfg = tenant_config(user)
        with app.state.pool.connection() as c:
            return reports.list_visits(c, user["tenant"], cfg, now(), period=period, status=status, limit=limit,
                                       hide_phone=user["role"] != "admin")

    @app.get("/api/visits/export.csv")
    def export_csv(period: str = Query("today", pattern="^(today|7d|all)$"), user: dict = Depends(admin_only)):
        cfg = tenant_config(user)
        with app.state.pool.connection() as c:
            rows = reports.list_visits(c, user["tenant"], cfg, now(), period=period, limit=500)
            audit.append(c, user["tenant"], user["username"], "export.csv", {"period": period, "rows": len(rows)})
        stamp = now().astimezone(__import__("zoneinfo").ZoneInfo(cfg.timezone)).strftime("%Y-%m-%d")
        return Response(reports.visits_csv(rows, cfg.timezone), media_type="text/csv; charset=utf-8",
                        headers={"Content-Disposition": f'attachment; filename="visits-{period}-{stamp}.csv"'})

    @app.post("/api/visits/{visit_id}/checkout")
    def checkout(visit_id: str, user: dict = Depends(current_user)):
        """One-tap check-out from the 'inside now' list (the same safe, audited save step as the sentence flow)."""
        try:
            return commit.commit_checkout(app.state.pool, tenant_id=user["tenant"], actor=user["username"], visit_id=visit_id)
        except commit.CommitRefused as e:
            raise HTTPException(409, str(e))

    @app.get("/api/activity")
    def activity(limit: int = Query(40, le=200), user: dict = Depends(admin_only)):
        with app.state.pool.connection() as c:
            return reports.activity(c, user["tenant"], limit)

    # ------------------------------------------------------------- directory (people who can be visited)
    def directory_call(fn):
        """Run a directory change in ONE transaction and translate its problems into clear HTTP answers."""
        try:
            with app.state.pool.connection() as c:
                return fn(c)
        except people.HostInputError as e:
            raise HTTPException(422, str(e))
        except people.AlreadyListed as e:
            raise HTTPException(409, {"code": "already_listed", "candidates": e.candidates,
                                      "message": "This person is already in the directory - pick them from the list."})
        except people.DuplicateHost as e:
            raise HTTPException(409, {"code": "duplicate", "candidates": e.candidates,
                                      "message": "Someone with this name (or one that sounds the same) already exists."})
        except people.NotFound:
            raise HTTPException(404, "not found")

    @app.get("/api/directory/hosts")
    def directory_list(include_inactive: bool = True, user: dict = Depends(admin_only)):
        with app.state.pool.connection() as c:
            return people.list_hosts(c, user["tenant"], include_inactive)

    @app.post("/api/directory/hosts")
    def directory_add(body: HostIn, user: dict = Depends(admin_only)):
        return directory_call(lambda c: people.create_host(
            c, user["tenant"], user["username"], name=body.name, department=body.department, email=body.email,
            aliases=body.aliases, force=body.force, request_id=body.request_id))

    @app.patch("/api/directory/hosts/{host_id}")
    def directory_edit(host_id: str, body: HostPatch, user: dict = Depends(admin_only)):
        changes = body.model_dump(exclude_none=True, exclude={"force"})
        return directory_call(lambda c: people.update_host(c, user["tenant"], user["username"], host_id, changes, force=body.force))

    @app.post("/api/host-requests")
    def request_host(body: HostRequestIn, user: dict = Depends(current_user)):
        return directory_call(lambda c: people.create_request(c, user["tenant"], user["username"], name=body.name,
                                                              department=body.department, note=body.note))

    @app.get("/api/host-requests")
    def host_requests(user: dict = Depends(admin_only)):
        with app.state.pool.connection() as c:
            return people.list_requests(c, user["tenant"])

    @app.post("/api/host-requests/{request_id}/dismiss")
    def dismiss_host_request(request_id: str, user: dict = Depends(admin_only)):
        return directory_call(lambda c: people.dismiss_request(c, user["tenant"], user["username"], request_id))

    @app.get("/api/config")
    def config(user: dict = Depends(current_user)):
        return config_payload(tenant_config(user))

    @app.put("/api/config")
    def update_config(body: TenantConfig, user: dict = Depends(admin_only)):
        with app.state.pool.connection() as c:
            updated = organization.update_profile(c, user["tenant"], user["username"], body)
        return config_payload(updated)

    @app.post("/api/visits/{visit_id}/decision")
    def decision(visit_id: str, body: DecisionIn, user: dict = Depends(admin_only)):
        try:
            return commit.decide_visit(app.state.pool, tenant_id=user["tenant"], actor=user["username"],
                                       visit_id=visit_id, approve=body.approve)
        except commit.CommitRefused as e:
            raise HTTPException(409, str(e))

    @app.post("/api/visits/autoclose")
    def autoclose(user: dict = Depends(admin_only)):
        return commit.autoclose_open_visits(app.state.pool, tenant_id=user["tenant"], actor=user["username"])

    @app.get("/api/audit")
    def audit_list(limit: int = Query(100, le=500), user: dict = Depends(admin_only)):
        with app.state.pool.connection() as c:
            return c.execute("SELECT seq, ts, actor, event_type, payload, hash FROM audit_log "
                             "WHERE tenant_id = %s ORDER BY seq DESC LIMIT %s", (user["tenant"], limit)).fetchall()

    @app.get("/api/audit/verify")
    def audit_verify(user: dict = Depends(admin_only)):
        with app.state.pool.connection() as c:
            return audit.verify_chain(c, user["tenant"])

    @app.get("/api/notifications")
    def notifications(user: dict = Depends(admin_only)):
        with app.state.pool.connection() as c:
            return c.execute("SELECT recipient, subject, body, channel, status, created_at, sent_at, "
                             "attempts, last_error FROM notifications "
                             "WHERE tenant_id = %s ORDER BY created_at DESC LIMIT 50", (user["tenant"],)).fetchall()

    return app


def app_factory() -> FastAPI:                            # uvicorn app.main:app_factory --factory
    return create_app()
