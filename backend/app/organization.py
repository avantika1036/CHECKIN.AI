"""Organization profile updates, kept separate from read-only report helpers."""
from psycopg.types.json import Jsonb

from . import audit
from .config_schema import TenantConfig


def update_profile(conn, tenant_id: str, actor: str, config: TenantConfig) -> TenantConfig:
    row = conn.execute(
        "SELECT config, config_version FROM tenants WHERE id = %s FOR UPDATE", (tenant_id,)
    ).fetchone()
    if not row:
        raise LookupError(f"unknown organization: {tenant_id}")

    old = TenantConfig.model_validate(row["config"]).model_dump(mode="json")
    new = config.model_dump(mode="json")
    changed = sorted(key for key in new if old.get(key) != new[key])
    version = row["config_version"] + 1
    conn.execute(
        "UPDATE tenants SET name = %s, config = %s, config_version = %s WHERE id = %s",
        (config.display_name, Jsonb(new), version, tenant_id),
    )
    if changed:
        audit.append(conn, tenant_id, actor, "organization.profile_updated",
                     {"config_version": version, "changed_fields": changed})
    return config
