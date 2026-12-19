-- Up Migration
CREATE UNIQUE INDEX staff_invite_digest ON staff(invite_token) WHERE invite_token IS NOT NULL;

-- Down Migration
DROP INDEX staff_invite_digest;
