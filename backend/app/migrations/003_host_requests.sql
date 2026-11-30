-- A guard meets a visitor asking for someone who is not in the directory. The guard cannot add people
-- (that is an admin power), so the guard sends a REQUEST; an admin adds the person or dismisses it.
CREATE TABLE host_requests (
    id           uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    tenant_id    text NOT NULL REFERENCES tenants(id),
    name         text NOT NULL,
    department   text,
    note         text,
    requested_by text NOT NULL,
    status       text NOT NULL DEFAULT 'open' CHECK (status IN ('open', 'added', 'dismissed')),
    created_at   timestamptz NOT NULL DEFAULT now(),
    resolved_by  text,
    resolved_at  timestamptz,
    host_id      uuid REFERENCES hosts(id)
);
CREATE INDEX host_requests_open_idx ON host_requests (tenant_id, status);
