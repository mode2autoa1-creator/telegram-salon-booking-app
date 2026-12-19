-- Up Migration
ALTER TABLE sync_outbox ADD COLUMN resync_id uuid;
CREATE INDEX sync_outbox_resync_pending ON sync_outbox (resync_id, next_attempt_at, id)
  WHERE resync_id IS NOT NULL AND status = 'pending';

-- Down Migration
DROP INDEX sync_outbox_resync_pending;
ALTER TABLE sync_outbox DROP COLUMN resync_id;
