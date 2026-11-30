"""The per-organisation configuration: the thing that makes checkIn.ai a *platform*.

A config is plain JSON stored in the `tenants` table. It is validated here when it is
loaded, so a typo (an unknown rule type, a broken regex, a bad time zone) is rejected
immediately instead of silently disabling a rule.
"""
import re
from typing import Annotated, Literal, Union
from zoneinfo import ZoneInfo

from pydantic import BaseModel, Field, field_validator, model_validator

Field_ = Literal["name", "phone", "host", "purpose"]
Severity = Literal["block", "needs_approval", "warn"]   # what happens when a rule FAILS
_HHMM = re.compile(r"^([01]\d|2[0-3]):[0-5]\d$")
_EMAIL = re.compile(r"^[^@\s]+@[^@\s]+\.[^@\s]+$")


class _Rule(BaseModel):
    id: str
    severity: Severity
    message: str


class RegexRule(_Rule):
    type: Literal["regex"]
    field: Field_
    pattern: str                      # value must match

    @field_validator("pattern")
    @classmethod
    def _compiles(cls, v: str) -> str:
        try:
            re.compile(v)
        except re.error as e:
            raise ValueError(f"invalid regex: {e}")
        return v


class EnumRule(_Rule):
    type: Literal["enum"]
    field: Field_
    allowed: list[str]                # value must be one of these (case-insensitive)


class BlacklistRule(_Rule):
    type: Literal["blacklist"]        # phone must not be on the blacklist table


class HostMustExistRule(_Rule):
    type: Literal["host_must_exist"]  # the person to meet must be found, unambiguously


class TimeWindowRule(_Rule):
    type: Literal["time_window"]      # arrival must fall inside [start, end] local time
    start: str
    end: str

    @field_validator("start", "end")
    @classmethod
    def _hhmm(cls, v: str) -> str:
        if not _HHMM.match(v):
            raise ValueError("time must look like HH:MM")
        return v


class PurposeTriggerRule(_Rule):
    type: Literal["purpose_triggers"]  # FAILS when the purpose contains any of these words
    keywords: list[str]


Rule = Annotated[
    Union[RegexRule, EnumRule, BlacklistRule, HostMustExistRule, TimeWindowRule, PurposeTriggerRule],
    Field(discriminator="type"),
]


class TenantConfig(BaseModel):
    display_name: str = Field(min_length=2, max_length=120)
    timezone: str = "Asia/Kolkata"
    host_label: str = Field(default="Person to meet", min_length=2, max_length=80)
    admin_notification_email: str | None = None
    required_fields: list[Field_] = ["name", "phone", "host", "purpose"]
    rules: list[Rule] = []
    autoclose_time: str | None = None          # 'HH:MM' local; open visits are closed after this
    overstay_minutes: int = Field(default=240, gt=0, le=1440)   # inside longer than this is highlighted as "overstaying"

    @field_validator("timezone")
    @classmethod
    def _tz(cls, v: str) -> str:
        try:
            ZoneInfo(v)
        except Exception:
            raise ValueError(f"unknown time zone: {v}")
        return v

    @field_validator("admin_notification_email")
    @classmethod
    def _email(cls, v: str | None) -> str | None:
        v = (v or "").strip() or None
        if v and (len(v) > 120 or not _EMAIL.fullmatch(v)):
            raise ValueError("email address does not look valid")
        return v

    @field_validator("autoclose_time")
    @classmethod
    def _autoclose_time(cls, v: str | None) -> str | None:
        if v is not None and not _HHMM.fullmatch(v):
            raise ValueError("auto-close time must look like HH:MM")
        return v

    @field_validator("required_fields")
    @classmethod
    def _required_fields(cls, v: list[Field_]) -> list[Field_]:
        if not v:
            raise ValueError("at least one required field must be selected")
        if len(v) != len(set(v)):
            raise ValueError("required fields must not contain duplicates")
        return v

    @model_validator(mode="after")
    def _unique_ids(self):
        ids = [r.id for r in self.rules]
        if len(ids) != len(set(ids)):
            raise ValueError("rule ids must be unique")
        return self
