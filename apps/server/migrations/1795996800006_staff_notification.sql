-- Up Migration
CREATE TABLE staff_notification (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  appointment_id uuid NOT NULL REFERENCES appointment,
  kind text NOT NULL CHECK (kind IN ('created','manual','rescheduled','rescheduled_by_staff','cancelled','payment_claimed','payment_reminder')),
  visit_at timestamptz NOT NULL,
  visit_status text NOT NULL,
  visit_status_changed_at timestamptz NOT NULL,
  send_at timestamptz NOT NULL,
  next_attempt_at timestamptz,
  sent_at timestamptz,
  status text NOT NULL DEFAULT 'pending',
  attempts integer NOT NULL DEFAULT 0,
  last_error text
);
CREATE INDEX staff_notification_due ON staff_notification (send_at, id) WHERE status = 'pending';
INSERT INTO staff_notification (appointment_id, kind, visit_at, visit_status, visit_status_changed_at, send_at)
  SELECT a.id, 'payment_reminder', a.start_at, a.status, a.status_changed_at, p.updated_at
  FROM appointment a JOIN payment p ON p.appointment_id = a.id
  WHERE a.status = 'held' AND p.status = 'claimed';

-- Down Migration
DROP TABLE staff_notification;
