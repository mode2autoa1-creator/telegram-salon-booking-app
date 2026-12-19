-- Up Migration
ALTER TABLE client ADD COLUMN pending_start_param text,
  ADD COLUMN language_selected boolean NOT NULL DEFAULT false;

-- Down Migration
ALTER TABLE client DROP pending_start_param, DROP language_selected;
