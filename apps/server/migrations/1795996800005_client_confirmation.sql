-- Up Migration
ALTER TABLE appointment ADD client_confirmed_at timestamptz;

-- Down Migration
ALTER TABLE appointment DROP client_confirmed_at;
