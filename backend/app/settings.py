"""All configuration comes from environment variables (see .env.example).

Why: secrets (API keys, JWT secret) must never be written in code or committed to git.
pydantic-settings reads the environment, validates types, and gives us one typed object.
"""
from functools import lru_cache
from email.utils import parseaddr

from pydantic import Field, field_validator, model_validator
from pydantic_settings import BaseSettings, SettingsConfigDict


class Settings(BaseSettings):
    model_config = SettingsConfigDict(env_file=".env", extra="ignore")

    database_url: str = "postgresql://postgres:postgres@localhost:5432/checkin"
    jwt_secret: str = "dev-only-secret-change-me-before-any-real-use-0123456789"
    jwt_ttl_minutes: int = 480

    # Which model(s) to use, in priority order, comma separated: "groq,gemini" (Groq first, Gemini as backup),
    # "groq", "gemini", or "none" (no AI: every sentence goes to the plain form).
    llm_provider: str = "groq,gemini"
    llm_timeout_seconds: int = 10           # per call; a slow provider is abandoned after this
    llm_max_attempts: int = 2
    llm_cooldown_seconds: int = 30          # a provider that just failed is skipped for this long

    ollama_base_url: str = "http://host.docker.internal:11434"
    ollama_model: str = "qwen2.5:3b"
    ollama_timeout_seconds: int = Field(default=120, ge=1, le=600)

    groq_api_key: str = ""
    groq_model: str = "openai/gpt-oss-20b"   # verify the current list in the Groq console
    groq_base_url: str = "https://api.groq.com/openai/v1"
    groq_reasoning_effort: str = ""         # only for reasoning models such as openai/gpt-oss-20b: low|medium|high

    gemini_api_key: str = ""
    gemini_model: str = "gemini-3.5-flash"  # verify the current name in Google AI Studio

    pending_expiry_minutes: int = 10        # an unconfirmed proposal is thrown away after this
    max_edit_rounds: int = 3                # after this many edits we send the guard to the plain form
    cors_origins: str = "http://localhost:5173"
    seed_password: str = "changeme123"      # password for the demo users created by the seed
    auto_seed: bool = False                 # true = load the demo organisations/users at startup (Docker uses this)

    smtp_host: str = ""
    smtp_port: int = Field(default=587, ge=1, le=65535)
    smtp_username: str = ""
    smtp_password: str = ""
    smtp_from: str = ""
    smtp_starttls: bool = True
    smtp_use_ssl: bool = False
    smtp_timeout_seconds: int = Field(default=10, ge=1, le=120)
    notification_poll_seconds: int = Field(default=15, ge=1, le=300)

    @field_validator("smtp_host")
    @classmethod
    def _smtp_host(cls, value: str) -> str:
        return value.strip()

    @field_validator("ollama_base_url")
    @classmethod
    def _ollama_base_url(cls, value: str) -> str:
        value = value.strip().rstrip("/")
        if not value.startswith(("http://", "https://")):
            raise ValueError("OLLAMA_BASE_URL must start with http:// or https://")
        return value

    @field_validator("ollama_model")
    @classmethod
    def _ollama_model(cls, value: str) -> str:
        value = value.strip()
        if not value:
            raise ValueError("OLLAMA_MODEL must not be empty")
        return value

    @field_validator("smtp_from")
    @classmethod
    def _smtp_from(cls, value: str) -> str:
        value = value.strip()
        address = parseaddr(value)[1]
        if value and (not address or "@" not in address or "\r" in value or "\n" in value):
            raise ValueError("SMTP_FROM must be a valid email address")
        return value

    @model_validator(mode="after")
    def _smtp_transport(self):
        if self.smtp_starttls and self.smtp_use_ssl:
            raise ValueError("SMTP_STARTTLS and SMTP_USE_SSL cannot both be enabled")
        return self

    @property
    def smtp_configured(self) -> bool:
        return bool(self.smtp_host.strip() and self.smtp_from.strip()
                    and not (self.smtp_starttls and self.smtp_use_ssl))


@lru_cache
def get_settings() -> Settings:
    return Settings()
