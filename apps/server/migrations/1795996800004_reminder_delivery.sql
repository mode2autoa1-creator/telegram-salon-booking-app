-- Up Migration
ALTER TABLE reminder ADD next_attempt_at timestamptz;
ALTER TABLE reminder DROP CONSTRAINT reminder_appointment_id_kind_send_at_key;
CREATE UNIQUE INDEX reminder_queued ON reminder (appointment_id, kind, send_at)
  WHERE status IN ('pending', 'dispatching');
CREATE INDEX reminder_due ON reminder (kind, COALESCE(next_attempt_at, send_at), id)
  WHERE status = 'pending';

-- Down Migration
DROP INDEX reminder_due, reminder_queued;
-- Older schemas can retain only one row per appointment, kind and scheduled time.
DELETE FROM reminder old USING reminder newer
  WHERE (old.appointment_id, old.kind, old.send_at) = (newer.appointment_id, newer.kind, newer.send_at)
    AND (COALESCE(old.sent_at, '-infinity'), old.id) < (COALESCE(newer.sent_at, '-infinity'), newer.id);
ALTER TABLE reminder ADD UNIQUE (appointment_id, kind, send_at);
ALTER TABLE reminder DROP next_attempt_at;
