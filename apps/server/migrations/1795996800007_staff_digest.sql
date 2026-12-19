-- Up Migration
CREATE TABLE staff_digest (
  staff_id uuid NOT NULL REFERENCES staff,
  local_date date NOT NULL,
  status text NOT NULL,
  sent_at timestamptz,
  last_error text,
  PRIMARY KEY (staff_id, local_date)
);

-- Down Migration
DROP TABLE staff_digest;
