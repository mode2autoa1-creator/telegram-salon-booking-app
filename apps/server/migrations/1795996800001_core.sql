-- Up Migration
ALTER TABLE settings
  ADD pending_timeout_hours integer CHECK (pending_timeout_hours > 0),
  ADD status_correction_hours integer NOT NULL DEFAULT 48 CHECK (status_correction_hours >= 0);
ALTER TABLE appointment ADD status_changed_at timestamptz;
UPDATE appointment SET status_changed_at = updated_at;
ALTER TABLE appointment ALTER status_changed_at SET DEFAULT now(), ALTER status_changed_at SET NOT NULL;
ALTER TABLE audit_log ADD details jsonb NOT NULL DEFAULT '{}', ADD actor_telegram_id bigint;
ALTER TABLE client ADD phone_verified boolean NOT NULL DEFAULT false;
CREATE UNIQUE INDEX client_verified_phone ON client(phone) WHERE phone_verified;
CREATE INDEX client_phone_lookup ON client(phone);
CREATE TABLE payment (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(), appointment_id uuid NOT NULL UNIQUE REFERENCES appointment,
  provider text NOT NULL DEFAULT 'manual' CHECK (provider = 'manual'),
  amount integer NOT NULL CHECK (amount >= 0), currency text NOT NULL,
  status text NOT NULL CHECK (status IN ('pending','claimed','confirmed','failed','refunded')),
  external_ref text, created_at timestamptz NOT NULL DEFAULT now(), updated_at timestamptz NOT NULL DEFAULT now()
);
INSERT INTO payment (appointment_id, amount, currency, status, created_at, updated_at)
SELECT id, deposit_required, currency, payment_status, created_at, updated_at FROM appointment WHERE deposit_required > 0;
CREATE TABLE reminder (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(), appointment_id uuid NOT NULL REFERENCES appointment,
  kind text NOT NULL DEFAULT 'appointment', send_at timestamptz NOT NULL, sent_at timestamptz,
  status text NOT NULL DEFAULT 'pending', attempts integer NOT NULL DEFAULT 0, last_error text,
  UNIQUE (appointment_id, kind, send_at)
);
INSERT INTO reminder (appointment_id, send_at)
SELECT DISTINCT a.id, a.start_at - make_interval(mins => offset_min)
FROM appointment a CROSS JOIN settings s CROSS JOIN unnest(s.reminder_offsets_min) offset_min
WHERE a.status IN ('held','pending','confirmed') AND a.start_at - make_interval(mins => offset_min) > now();
CREATE TABLE time_off (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(), staff_id uuid NOT NULL REFERENCES staff,
  start_at timestamptz NOT NULL, end_at timestamptz NOT NULL CHECK (end_at > start_at), reason text
);
CREATE INDEX time_off_schedule ON time_off(staff_id, start_at, end_at);
CREATE INDEX appointment_held_due ON appointment(hold_expires_at) WHERE status = 'held';
CREATE INDEX appointment_pending_due ON appointment(start_at, status_changed_at) WHERE status = 'pending';

-- Down Migration
DROP TABLE reminder, payment, time_off;
DROP INDEX appointment_held_due, appointment_pending_due, client_verified_phone, client_phone_lookup;
ALTER TABLE client DROP phone_verified;
ALTER TABLE appointment DROP status_changed_at;
ALTER TABLE audit_log DROP details, DROP actor_telegram_id;
ALTER TABLE settings DROP pending_timeout_hours, DROP status_correction_hours;
