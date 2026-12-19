-- Up Migration
CREATE TABLE sheet_rows (
  destination text NOT NULL,
  sheet text NOT NULL CHECK (sheet IN ('Записи', 'Клиенты')),
  entity_id uuid NOT NULL,
  row_number integer NOT NULL CHECK (row_number >= 2),
  PRIMARY KEY (destination, sheet, entity_id)
);

CREATE TABLE ledger_sync_state (
  destination text PRIMARY KEY,
  last_success_at timestamptz,
  last_error_at timestamptz,
  last_error text
);

-- Down Migration
DROP TABLE ledger_sync_state, sheet_rows;
