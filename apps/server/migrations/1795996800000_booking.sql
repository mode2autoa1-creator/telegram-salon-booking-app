-- Up Migration
CREATE EXTENSION IF NOT EXISTS btree_gist WITH SCHEMA public;

CREATE TABLE business (
  id integer PRIMARY KEY CHECK (id = 1),
  name text NOT NULL, description text NOT NULL, address text, map_url text, contacts text,
  timezone text NOT NULL, currency text NOT NULL, default_language text NOT NULL,
  enabled_languages text[] NOT NULL, policy_url text
);
CREATE TABLE settings (
  business_id integer PRIMARY KEY REFERENCES business,
  slot_step_min integer NOT NULL DEFAULT 15 CHECK (slot_step_min > 0),
  min_notice_hours integer NOT NULL DEFAULT 1 CHECK (min_notice_hours >= 0),
  max_advance_days integer NOT NULL DEFAULT 30 CHECK (max_advance_days >= 0),
  cancel_window_hours integer NOT NULL DEFAULT 12, auto_confirm boolean NOT NULL DEFAULT true,
  hold_minutes integer NOT NULL DEFAULT 15 CHECK (hold_minutes > 0),
  reminder_offsets_min integer[] NOT NULL DEFAULT '{1440,120}', digest_time time,
  deposit_requisites text, deposit_link text
);
CREATE TABLE staff (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(), telegram_id bigint UNIQUE,
  name jsonb NOT NULL, bio jsonb NOT NULL DEFAULT '{}', photo text, timezone text NOT NULL,
  priority integer NOT NULL DEFAULT 0, is_active boolean NOT NULL DEFAULT true,
  invite_token text, expires_at timestamptz
);
-- Monetary amounts are integer minor units. Percent deposits use whole percentages.
CREATE TABLE service (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(), category_id uuid,
  name jsonb NOT NULL, description jsonb NOT NULL DEFAULT '{}', duration_min integer NOT NULL CHECK (duration_min > 0),
  buffer_min integer NOT NULL DEFAULT 0 CHECK (buffer_min >= 0), price_amount integer NOT NULL CHECK (price_amount >= 0),
  deposit_type text NOT NULL DEFAULT 'none' CHECK (deposit_type IN ('none','fixed','percent')),
  deposit_value integer NOT NULL DEFAULT 0 CHECK (deposit_value >= 0 AND (deposit_type <> 'percent' OR deposit_value <= 100)),
  photo text, sort_order integer NOT NULL DEFAULT 0, is_active boolean NOT NULL DEFAULT true
);
CREATE TABLE staff_service (
  staff_id uuid REFERENCES staff, service_id uuid REFERENCES service,
  price_override integer CHECK (price_override >= 0), duration_override integer CHECK (duration_override > 0),
  PRIMARY KEY (staff_id, service_id)
);
CREATE TABLE working_hours (
  staff_id uuid REFERENCES staff, weekday integer CHECK (weekday BETWEEN 1 AND 7),
  start_time time, end_time time NOT NULL CHECK (end_time > start_time),
  PRIMARY KEY (staff_id, weekday, start_time)
);
CREATE TABLE client (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(), telegram_id bigint UNIQUE, username text, name text NOT NULL,
  phone text NOT NULL, language text NOT NULL, timezone text NOT NULL, notes text, consent_at timestamptz,
  bot_blocked boolean NOT NULL DEFAULT false, no_show_count integer NOT NULL DEFAULT 0,
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE TABLE appointment (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(), staff_id uuid NOT NULL REFERENCES staff,
  client_id uuid NOT NULL REFERENCES client, start_at timestamptz NOT NULL, end_at timestamptz NOT NULL,
  buffer_min integer NOT NULL CHECK (buffer_min >= 0), occupied_end timestamptz NOT NULL,
  status text NOT NULL CHECK (status IN ('held','pending','confirmed','completed','no_show','cancelled_by_client','cancelled_by_staff','expired')),
  source text NOT NULL CHECK (source IN ('miniapp','manual')), start_param_source text,
  channel text NOT NULL CHECK (channel IN ('miniapp','instagram','phone','walk_in','other')),
  price_total integer NOT NULL CHECK (price_total >= 0), currency text NOT NULL, deposit_required integer NOT NULL DEFAULT 0,
  payment_status text NOT NULL, client_comment text, cancel_reason text, hold_expires_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now(), updated_at timestamptz NOT NULL DEFAULT now(),
  idempotency_key uuid, UNIQUE (client_id, idempotency_key),
  CHECK (end_at > start_at AND occupied_end >= end_at),
  CONSTRAINT appointment_staff_time EXCLUDE USING gist
    (staff_id WITH =, tstzrange(start_at, occupied_end, '[)') WITH &&)
    WHERE (status IN ('held','pending','confirmed'))
);
CREATE TABLE appointment_service (
  appointment_id uuid REFERENCES appointment, service_id uuid REFERENCES service ON DELETE SET NULL,
  name_snapshot jsonb NOT NULL, duration_snapshot integer NOT NULL CHECK (duration_snapshot > 0),
  price_snapshot integer NOT NULL CHECK (price_snapshot >= 0), position integer NOT NULL CHECK (position >= 0),
  PRIMARY KEY (appointment_id, position)
);
CREATE TABLE sync_outbox (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(), entity text NOT NULL, entity_id uuid NOT NULL, op text NOT NULL,
  payload jsonb NOT NULL DEFAULT '{}', attempts integer NOT NULL DEFAULT 0,
  next_attempt_at timestamptz NOT NULL DEFAULT now(), status text NOT NULL DEFAULT 'pending'
);
CREATE INDEX sync_outbox_due ON sync_outbox (next_attempt_at, id) WHERE status = 'pending';
CREATE TABLE audit_log (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(), actor_id uuid, action text NOT NULL,
  entity_id uuid NOT NULL, created_at timestamptz NOT NULL DEFAULT now()
);

-- Down Migration
DROP TABLE audit_log, sync_outbox, appointment_service, appointment, client,
  working_hours, staff_service, service, staff, settings, business;
