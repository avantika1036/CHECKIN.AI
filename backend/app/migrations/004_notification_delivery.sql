ALTER TABLE notifications
    ADD COLUMN subject text NOT NULL DEFAULT 'checkIn.ai notification',
    ADD COLUMN attempts integer NOT NULL DEFAULT 0,
    ADD COLUMN next_attempt_at timestamptz NOT NULL DEFAULT now(),
    ADD COLUMN last_error text,
    ADD COLUMN sent_at timestamptz,
    ADD COLUMN event_key text;

UPDATE notifications SET status = 'logged' WHERE channel = 'log' AND status = 'queued';

CREATE UNIQUE INDEX notifications_event_key_idx
    ON notifications (event_key) WHERE event_key IS NOT NULL;
CREATE INDEX notifications_pending_email_idx
    ON notifications (next_attempt_at, created_at)
    WHERE channel = 'email' AND status IN ('queued', 'waiting_for_config');
