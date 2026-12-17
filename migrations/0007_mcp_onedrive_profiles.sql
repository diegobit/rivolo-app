-- Allow OneDrive notebooks in Agent access. A OneDrive profile is bound to one
-- daily notebook folder by its Microsoft Graph address, which is kept in
-- daily_folder_id; onedrive_folder_name is the name shown to people.
--
-- SQLite cannot change a CHECK in place, and dropping the profiles table
-- deletes every row that cascades from it. Those rows are copied aside, the
-- profiles table is rebuilt, and the rows are put back unchanged. The child
-- tables keep their definitions, indexes and triggers. No existing profile,
-- membership, token, grant or write record changes.

CREATE TABLE mcp_v7_members AS SELECT * FROM mcp_connection_members;
CREATE TABLE mcp_v7_tokens AS SELECT * FROM mcp_personal_tokens;
CREATE TABLE mcp_v7_codes AS SELECT * FROM mcp_oauth_authorization_codes;
CREATE TABLE mcp_v7_families AS SELECT * FROM mcp_oauth_token_families;
CREATE TABLE mcp_v7_grants AS SELECT * FROM mcp_oauth_token_grants;
CREATE TABLE mcp_v7_writes AS SELECT * FROM mcp_write_operations;
CREATE TABLE mcp_v7_setup_targets AS SELECT * FROM mcp_setup_targets;

CREATE TABLE mcp_provider_profiles_v7 (
  profile_id TEXT PRIMARY KEY NOT NULL,
  provider TEXT NOT NULL CHECK (provider IN ('dropbox', 'google-drive', 'onedrive')),
  provider_account_id TEXT NOT NULL,
  target_key TEXT NOT NULL,
  provider_email TEXT,
  provider_name TEXT,
  dropbox_path TEXT,
  google_file_id TEXT,
  google_folder_id TEXT,
  google_file_name TEXT,
  onedrive_folder_name TEXT,
  time_zone TEXT NOT NULL,
  encrypted_refresh_token TEXT NOT NULL,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  revoked_at TEXT,
  daily_folder_id TEXT,
  credential_refreshed_at TEXT,
  CHECK (
    (
      provider = 'dropbox'
      AND dropbox_path IS NOT NULL
      AND google_file_id IS NULL
      AND google_folder_id IS NULL
      AND google_file_name IS NULL
      AND onedrive_folder_name IS NULL
    )
    OR
    (
      provider = 'google-drive'
      AND dropbox_path IS NULL
      AND google_file_id IS NOT NULL
      AND google_file_name IS NOT NULL
      AND onedrive_folder_name IS NULL
    )
    OR
    (
      provider = 'onedrive'
      AND dropbox_path IS NULL
      AND google_file_id IS NULL
      AND google_folder_id IS NULL
      AND google_file_name IS NULL
      AND onedrive_folder_name IS NOT NULL
      AND daily_folder_id IS NOT NULL
      AND target_key = lower(daily_folder_id)
    )
  )
);

INSERT INTO mcp_provider_profiles_v7 (
  profile_id, provider, provider_account_id, target_key, provider_email, provider_name,
  dropbox_path, google_file_id, google_folder_id, google_file_name, time_zone,
  encrypted_refresh_token, created_at, updated_at, revoked_at, daily_folder_id,
  credential_refreshed_at
)
SELECT
  profile_id, provider, provider_account_id, target_key, provider_email, provider_name,
  dropbox_path, google_file_id, google_folder_id, google_file_name, time_zone,
  encrypted_refresh_token, created_at, updated_at, revoked_at, daily_folder_id,
  credential_refreshed_at
FROM mcp_provider_profiles;

DELETE FROM mcp_oauth_token_grants;
DELETE FROM mcp_oauth_token_families;
DELETE FROM mcp_oauth_authorization_codes;
DELETE FROM mcp_personal_tokens;
DELETE FROM mcp_write_operations;
DELETE FROM mcp_connection_members;
DROP TABLE mcp_provider_profiles;

ALTER TABLE mcp_provider_profiles_v7 RENAME TO mcp_provider_profiles;

CREATE UNIQUE INDEX mcp_provider_profiles_active_target_unique
  ON mcp_provider_profiles (provider, provider_account_id, target_key)
  WHERE revoked_at IS NULL;

CREATE INDEX mcp_provider_profiles_credential_refresh
  ON mcp_provider_profiles (provider, credential_refreshed_at)
  WHERE revoked_at IS NULL;

INSERT INTO mcp_connection_members SELECT * FROM mcp_v7_members;
INSERT INTO mcp_personal_tokens SELECT * FROM mcp_v7_tokens;
INSERT INTO mcp_oauth_authorization_codes SELECT * FROM mcp_v7_codes;
INSERT INTO mcp_oauth_token_families SELECT * FROM mcp_v7_families;
INSERT INTO mcp_oauth_token_grants SELECT * FROM mcp_v7_grants;
INSERT INTO mcp_write_operations SELECT * FROM mcp_v7_writes;

-- Setup transactions in progress keep their staged notebooks.
DROP TABLE mcp_setup_targets;

CREATE TABLE mcp_setup_targets (
  transaction_id TEXT NOT NULL,
  workspace_key TEXT NOT NULL,
  workspace_label TEXT NOT NULL,
  display_order INTEGER NOT NULL DEFAULT 0,
  provider TEXT NOT NULL CHECK (provider IN ('dropbox', 'google-drive', 'onedrive')),
  provider_account_id TEXT NOT NULL,
  target_key TEXT NOT NULL,
  provider_email TEXT,
  provider_name TEXT,
  dropbox_path TEXT,
  google_file_id TEXT,
  google_folder_id TEXT,
  google_file_name TEXT,
  onedrive_folder_name TEXT,
  daily_folder_id TEXT,
  time_zone TEXT NOT NULL,
  encrypted_refresh_token TEXT NOT NULL,
  verified_at TEXT NOT NULL,
  PRIMARY KEY (transaction_id, workspace_key),
  FOREIGN KEY (transaction_id)
    REFERENCES mcp_setup_transactions(transaction_id)
    ON DELETE CASCADE,
  CHECK (
    provider <> 'onedrive'
    OR (
      onedrive_folder_name IS NOT NULL
      AND daily_folder_id IS NOT NULL
      AND target_key = lower(daily_folder_id)
    )
  )
);

INSERT INTO mcp_setup_targets (
  transaction_id, workspace_key, workspace_label, display_order, provider,
  provider_account_id, target_key, provider_email, provider_name, dropbox_path,
  google_file_id, google_folder_id, google_file_name, daily_folder_id, time_zone,
  encrypted_refresh_token, verified_at
)
SELECT
  transaction_id, workspace_key, workspace_label, display_order, provider,
  provider_account_id, target_key, provider_email, provider_name, dropbox_path,
  google_file_id, google_folder_id, google_file_name, daily_folder_id, time_zone,
  encrypted_refresh_token, verified_at
FROM mcp_v7_setup_targets;

DROP TABLE mcp_v7_members;
DROP TABLE mcp_v7_tokens;
DROP TABLE mcp_v7_codes;
DROP TABLE mcp_v7_families;
DROP TABLE mcp_v7_grants;
DROP TABLE mcp_v7_writes;
DROP TABLE mcp_v7_setup_targets;

-- Dropping the profiles table also dropped its triggers.
CREATE TRIGGER mcp_revoke_personal_tokens_after_profile_revoke
AFTER UPDATE OF revoked_at ON mcp_provider_profiles
WHEN OLD.revoked_at IS NULL AND NEW.revoked_at IS NOT NULL
BEGIN
  UPDATE mcp_personal_tokens
  SET revoked_at = NEW.revoked_at
  WHERE profile_id = NEW.profile_id AND revoked_at IS NULL;
END;

CREATE TRIGGER mcp_revoke_oauth_after_profile_revoke
AFTER UPDATE OF revoked_at ON mcp_provider_profiles
WHEN OLD.revoked_at IS NULL AND NEW.revoked_at IS NOT NULL
BEGIN
  UPDATE mcp_oauth_token_families
  SET revoked_at = NEW.revoked_at
  WHERE profile_id = NEW.profile_id AND revoked_at IS NULL;

  UPDATE mcp_oauth_authorization_codes
  SET used_at = NEW.revoked_at
  WHERE profile_id = NEW.profile_id AND used_at IS NULL;
END;

CREATE TRIGGER mcp_revoke_connection_members_after_profile_revoke
AFTER UPDATE OF revoked_at ON mcp_provider_profiles
WHEN OLD.revoked_at IS NULL AND NEW.revoked_at IS NOT NULL
BEGIN
  UPDATE mcp_connection_members
  SET revoked_at = NEW.revoked_at
  WHERE profile_id = NEW.profile_id AND revoked_at IS NULL;
END;
