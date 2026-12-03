CREATE TABLE IF NOT EXISTS tf_channels (
  id text PRIMARY KEY,
  name text NOT NULL UNIQUE,
  context text NOT NULL DEFAULT '',
  repo text NOT NULL DEFAULT '',
  github_user_id text NOT NULL,
  created_at bigint NOT NULL
);

ALTER TABLE tf_channels ADD COLUMN IF NOT EXISTS removed_at bigint;

CREATE TABLE IF NOT EXISTS tf_members (
  id text PRIMARY KEY,
  name text,
  email text
);

ALTER TABLE tf_members ADD COLUMN IF NOT EXISTS role text NOT NULL DEFAULT 'member' CHECK (role IN ('admin', 'member'));

CREATE TABLE IF NOT EXISTS tf_memberships (
  channel_id text NOT NULL REFERENCES tf_channels(id) ON DELETE CASCADE,
  user_id text NOT NULL REFERENCES tf_members(id) ON DELETE CASCADE,
  PRIMARY KEY (channel_id, user_id)
);
CREATE INDEX IF NOT EXISTS tf_memberships_user_idx ON tf_memberships (user_id, channel_id);

CREATE TABLE IF NOT EXISTS tf_invites (
  token_hash text PRIMARY KEY,
  channel_id text NOT NULL REFERENCES tf_channels(id) ON DELETE CASCADE,
  email text NOT NULL,
  expires_at bigint NOT NULL
);
CREATE INDEX IF NOT EXISTS tf_invites_expiry_idx ON tf_invites (expires_at);

CREATE TABLE IF NOT EXISTS tf_messages (
  id text PRIMARY KEY,
  channel_id text NOT NULL REFERENCES tf_channels(id) ON DELETE CASCADE,
  author_id text NOT NULL,
  author text,
  content text NOT NULL,
  created_at bigint NOT NULL,
  ordinal bigserial NOT NULL UNIQUE
);
CREATE INDEX IF NOT EXISTS tf_messages_channel_order_idx ON tf_messages (channel_id, ordinal DESC);

CREATE TABLE IF NOT EXISTS tf_requests (
  channel_id text NOT NULL REFERENCES tf_channels(id) ON DELETE CASCADE,
  author_id text NOT NULL,
  request_id text NOT NULL,
  message jsonb NOT NULL,
  expires_at bigint NOT NULL,
  PRIMARY KEY (channel_id, author_id, request_id)
);
CREATE INDEX IF NOT EXISTS tf_requests_expiry_idx ON tf_requests (channel_id, expires_at);

CREATE TABLE IF NOT EXISTS tf_runtimes (
  channel_id text PRIMARY KEY REFERENCES tf_channels(id) ON DELETE CASCADE,
  data jsonb NOT NULL
);

CREATE TABLE IF NOT EXISTS tf_skills (
  id text PRIMARY KEY,
  channel_id text NOT NULL REFERENCES tf_channels(id) ON DELETE CASCADE,
  name text NOT NULL,
  description text NOT NULL,
  instructions text NOT NULL,
  revision integer NOT NULL DEFAULT 1,
  updated_by text NOT NULL,
  updated_at bigint NOT NULL,
  UNIQUE (channel_id, name)
);

-- A name never identifies the public onboarding channel. Existing names stay private.
ALTER TABLE tf_channels ADD COLUMN IF NOT EXISTS system_kind text CHECK (system_kind = 'welcome');
CREATE UNIQUE INDEX IF NOT EXISTS tf_channels_system_kind_idx ON tf_channels (system_kind) WHERE system_kind IS NOT NULL;

CREATE OR REPLACE FUNCTION tf_protect_welcome() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP = 'DELETE' THEN
    IF OLD.system_kind = 'welcome' THEN RAISE EXCEPTION 'The welcome channel cannot be deleted'; END IF;
    RETURN OLD;
  END IF;
  IF TG_OP = 'UPDATE' AND NEW.system_kind IS DISTINCT FROM OLD.system_kind THEN
    RAISE EXCEPTION 'The channel system marker is immutable';
  END IF;
  IF NEW.system_kind = 'welcome' AND (NEW.removed_at IS NOT NULL OR NEW.repo <> '') THEN
    RAISE EXCEPTION 'The welcome channel must remain available without a repository';
  END IF;
  RETURN NEW;
END;
$$;
DROP TRIGGER IF EXISTS tf_protect_welcome ON tf_channels;
CREATE TRIGGER tf_protect_welcome BEFORE INSERT OR UPDATE OR DELETE ON tf_channels
  FOR EACH ROW EXECUTE FUNCTION tf_protect_welcome();

CREATE TABLE IF NOT EXISTS tf_channel_grants (
  id text PRIMARY KEY,
  channel_id text NOT NULL REFERENCES tf_channels(id) ON DELETE CASCADE,
  email text NOT NULL,
  created_by text NOT NULL,
  expires_at bigint NOT NULL,
  UNIQUE (channel_id, email)
);
CREATE INDEX IF NOT EXISTS tf_channel_grants_email_idx ON tf_channel_grants (email, expires_at);
CREATE TABLE IF NOT EXISTS tf_grant_challenges (
  token_hash text PRIMARY KEY,
  grant_id text NOT NULL REFERENCES tf_channel_grants(id) ON DELETE CASCADE,
  actor_id text NOT NULL,
  session_id text NOT NULL,
  expires_at bigint NOT NULL,
  UNIQUE (grant_id, actor_id, session_id)
);
