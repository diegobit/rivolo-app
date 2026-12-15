-- Support customizable Agent access workspace connections, allowing multiple
-- notebooks per provider account (distinguished by canonical target identity),
-- browser-bound setup transactions, and legacy single-profile access.
--
-- SQLite cannot alter or drop table constraints in place without triggering
-- ON DELETE CASCADE during DROP TABLE, so child tables are copied aside, the
-- parent and child tables are rebuilt, and all existing rows are restored with
-- identical IDs, token hashes, OAuth grants, and write history.

CREATE TABLE mcp_connections (
  connection_id TEXT PRIMARY KEY NOT NULL,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  revoked_at TEXT
);

CREATE TABLE mcp_v6_write_operations AS SELECT * FROM mcp_write_operations;
CREATE TABLE mcp_v6_personal_tokens AS SELECT * FROM mcp_personal_tokens;
CREATE TABLE mcp_v6_oauth_codes AS SELECT * FROM mcp_oauth_authorization_codes;
CREATE TABLE mcp_v6_oauth_families AS SELECT * FROM mcp_oauth_token_families;
CREATE TABLE mcp_v6_oauth_grants AS SELECT * FROM mcp_oauth_token_grants;

CREATE TABLE mcp_provider_profiles_v6 (
  profile_id TEXT PRIMARY KEY NOT NULL,
  provider TEXT NOT NULL CHECK (provider IN ('dropbox', 'google-drive')),
  provider_account_id TEXT NOT NULL,
  target_key TEXT NOT NULL,
  provider_email TEXT,
  provider_name TEXT,
  dropbox_path TEXT,
  google_file_id TEXT,
  google_folder_id TEXT,
  google_file_name TEXT,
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
    )
    OR
    (
      provider = 'google-drive'
      AND dropbox_path IS NULL
      AND google_file_id IS NOT NULL
      AND google_file_name IS NOT NULL
    )
  )
);

INSERT INTO mcp_provider_profiles_v6 (
  profile_id, provider, provider_account_id, target_key, provider_email, provider_name,
  dropbox_path, google_file_id, google_folder_id, google_file_name, time_zone,
  encrypted_refresh_token, created_at, updated_at, revoked_at, daily_folder_id,
  credential_refreshed_at
)
SELECT
  profile_id, provider, provider_account_id,
  CASE provider
    -- SQLite lower() only folds ASCII A-Z; fold Latin-1 uppercase accented
    -- characters too so migrated Dropbox paths match JS toLowerCase().
    WHEN 'dropbox' THEN
      replace(replace(replace(replace(replace(replace(replace(replace(
      replace(replace(replace(replace(replace(replace(replace(replace(
      replace(replace(replace(replace(replace(replace(replace(replace(
      replace(replace(replace(replace(replace(replace(
        lower(dropbox_path),
        'À', 'à'), 'Á', 'á'), 'Â', 'â'), 'Ã', 'ã'), 'Ä', 'ä'), 'Å', 'å'), 'Æ', 'æ'), 'Ç', 'ç'),
        'È', 'è'), 'É', 'é'), 'Ê', 'ê'), 'Ë', 'ë'), 'Ì', 'ì'), 'Í', 'í'), 'Î', 'î'), 'Ï', 'ï'),
        'Ð', 'ð'), 'Ñ', 'ñ'), 'Ò', 'ò'), 'Ó', 'ó'), 'Ô', 'ô'), 'Õ', 'õ'), 'Ö', 'ö'), 'Ø', 'ø'),
        'Ù', 'ù'), 'Ú', 'ú'), 'Û', 'û'), 'Ü', 'ü'), 'Ý', 'ý'), 'Þ', 'þ')
    WHEN 'google-drive' THEN google_file_id
  END,
  provider_email, provider_name,
  dropbox_path, google_file_id, google_folder_id, google_file_name, time_zone,
  encrypted_refresh_token, created_at, updated_at, revoked_at, daily_folder_id,
  updated_at
FROM mcp_provider_profiles;

DROP TABLE mcp_oauth_token_grants;
DROP TABLE mcp_oauth_token_families;
DROP TABLE mcp_oauth_authorization_codes;
DROP TABLE mcp_personal_tokens;
DROP TABLE mcp_write_operations;
DROP TABLE mcp_provider_profiles;

ALTER TABLE mcp_provider_profiles_v6 RENAME TO mcp_provider_profiles;

CREATE UNIQUE INDEX mcp_provider_profiles_active_target_unique
  ON mcp_provider_profiles (provider, provider_account_id, target_key)
  WHERE revoked_at IS NULL;

CREATE INDEX mcp_provider_profiles_credential_refresh
  ON mcp_provider_profiles (provider, credential_refreshed_at)
  WHERE revoked_at IS NULL;

CREATE TABLE mcp_connection_members (
  connection_id TEXT NOT NULL,
  workspace_key TEXT NOT NULL,
  workspace_label TEXT NOT NULL,
  display_order INTEGER NOT NULL DEFAULT 0,
  profile_id TEXT NOT NULL,
  created_at TEXT NOT NULL,
  revoked_at TEXT,
  PRIMARY KEY (connection_id, workspace_key),
  FOREIGN KEY (connection_id)
    REFERENCES mcp_connections(connection_id)
    ON DELETE CASCADE,
  FOREIGN KEY (profile_id)
    REFERENCES mcp_provider_profiles(profile_id)
    ON DELETE CASCADE
);

CREATE INDEX mcp_connection_members_profile
  ON mcp_connection_members (profile_id, revoked_at);

CREATE TABLE mcp_personal_tokens (
  token_id TEXT PRIMARY KEY NOT NULL,
  profile_id TEXT,
  connection_id TEXT,
  name TEXT NOT NULL CHECK (length(name) BETWEEN 1 AND 80),
  token_hash TEXT NOT NULL UNIQUE CHECK (length(token_hash) = 64),
  token_prefix TEXT NOT NULL CHECK (length(token_prefix) BETWEEN 8 AND 16),
  scopes TEXT NOT NULL DEFAULT 'notes:read notes:write'
    CHECK (scopes = 'notes:read notes:write'),
  created_at TEXT NOT NULL,
  last_used_at TEXT,
  revoked_at TEXT,
  FOREIGN KEY (profile_id)
    REFERENCES mcp_provider_profiles(profile_id)
    ON DELETE CASCADE,
  FOREIGN KEY (connection_id)
    REFERENCES mcp_connections(connection_id)
    ON DELETE CASCADE,
  CHECK (
    (profile_id IS NOT NULL AND connection_id IS NULL)
    OR
    (profile_id IS NULL AND connection_id IS NOT NULL)
  )
);

CREATE INDEX mcp_personal_tokens_profile_created
  ON mcp_personal_tokens (profile_id, created_at DESC);

CREATE INDEX mcp_personal_tokens_connection_created
  ON mcp_personal_tokens (connection_id, created_at DESC);

CREATE TABLE mcp_oauth_authorization_codes (
  code_hash TEXT PRIMARY KEY NOT NULL CHECK (length(code_hash) = 64),
  profile_id TEXT,
  connection_id TEXT,
  client_id TEXT NOT NULL,
  redirect_uri TEXT NOT NULL,
  code_challenge TEXT NOT NULL,
  scopes TEXT NOT NULL,
  resource TEXT NOT NULL,
  created_at TEXT NOT NULL,
  expires_at TEXT NOT NULL,
  used_at TEXT,
  FOREIGN KEY (profile_id)
    REFERENCES mcp_provider_profiles(profile_id)
    ON DELETE CASCADE,
  FOREIGN KEY (connection_id)
    REFERENCES mcp_connections(connection_id)
    ON DELETE CASCADE,
  FOREIGN KEY (client_id)
    REFERENCES mcp_oauth_clients(client_id)
    ON DELETE CASCADE,
  CHECK (
    (profile_id IS NOT NULL AND connection_id IS NULL)
    OR
    (profile_id IS NULL AND connection_id IS NOT NULL)
  )
);

CREATE INDEX mcp_oauth_codes_expiry
  ON mcp_oauth_authorization_codes (expires_at);

CREATE TABLE mcp_oauth_token_families (
  family_id TEXT PRIMARY KEY NOT NULL,
  profile_id TEXT,
  connection_id TEXT,
  client_id TEXT NOT NULL,
  resource TEXT NOT NULL,
  created_at TEXT NOT NULL,
  revoked_at TEXT,
  FOREIGN KEY (profile_id)
    REFERENCES mcp_provider_profiles(profile_id)
    ON DELETE CASCADE,
  FOREIGN KEY (connection_id)
    REFERENCES mcp_connections(connection_id)
    ON DELETE CASCADE,
  FOREIGN KEY (client_id)
    REFERENCES mcp_oauth_clients(client_id)
    ON DELETE CASCADE,
  CHECK (
    (profile_id IS NOT NULL AND connection_id IS NULL)
    OR
    (profile_id IS NULL AND connection_id IS NOT NULL)
  )
);

CREATE INDEX mcp_oauth_families_profile
  ON mcp_oauth_token_families (profile_id, created_at DESC);

CREATE INDEX mcp_oauth_families_connection
  ON mcp_oauth_token_families (connection_id, created_at DESC);

CREATE TABLE mcp_oauth_token_grants (
  grant_id TEXT PRIMARY KEY NOT NULL,
  family_id TEXT NOT NULL,
  access_token_hash TEXT NOT NULL UNIQUE CHECK (length(access_token_hash) = 64),
  refresh_token_hash TEXT NOT NULL UNIQUE CHECK (length(refresh_token_hash) = 64),
  scopes TEXT NOT NULL,
  created_at TEXT NOT NULL,
  access_expires_at TEXT NOT NULL,
  refresh_expires_at TEXT NOT NULL,
  access_revoked_at TEXT,
  refresh_used_at TEXT,
  FOREIGN KEY (family_id)
    REFERENCES mcp_oauth_token_families(family_id)
    ON DELETE CASCADE
);

CREATE INDEX mcp_oauth_grants_family
  ON mcp_oauth_token_grants (family_id, created_at DESC);

CREATE TABLE mcp_write_operations (
  profile_id TEXT,
  connection_id TEXT,
  operation_id TEXT NOT NULL,
  input_hash TEXT NOT NULL,
  state TEXT NOT NULL CHECK (state IN ('pending', 'completed')),
  result_json TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  PRIMARY KEY (profile_id, operation_id),
  FOREIGN KEY (profile_id)
    REFERENCES mcp_provider_profiles(profile_id)
    ON DELETE CASCADE,
  FOREIGN KEY (connection_id)
    REFERENCES mcp_connections(connection_id)
    ON DELETE CASCADE,
  CHECK (
    (profile_id IS NOT NULL AND connection_id IS NULL)
    OR
    (profile_id IS NULL AND connection_id IS NOT NULL)
  ),
  CHECK (
    (state = 'pending' AND result_json IS NULL)
    OR
    (state = 'completed' AND result_json IS NOT NULL)
  )
);

CREATE UNIQUE INDEX mcp_write_operations_connection_unique
  ON mcp_write_operations (connection_id, operation_id)
  WHERE connection_id IS NOT NULL;

CREATE INDEX mcp_write_operations_updated_at_idx
  ON mcp_write_operations(updated_at);

INSERT INTO mcp_personal_tokens (
  token_id, profile_id, connection_id, name, token_hash, token_prefix,
  scopes, created_at, last_used_at, revoked_at
)
SELECT
  token_id, profile_id, NULL, name, token_hash, token_prefix,
  scopes, created_at, last_used_at, revoked_at
FROM mcp_v6_personal_tokens;

INSERT INTO mcp_oauth_authorization_codes (
  code_hash, profile_id, connection_id, client_id, redirect_uri, code_challenge,
  scopes, resource, created_at, expires_at, used_at
)
SELECT
  code_hash, profile_id, NULL, client_id, redirect_uri, code_challenge,
  scopes, resource, created_at, expires_at, used_at
FROM mcp_v6_oauth_codes;

INSERT INTO mcp_oauth_token_families (
  family_id, profile_id, connection_id, client_id, resource, created_at, revoked_at
)
SELECT
  family_id, profile_id, NULL, client_id, resource, created_at, revoked_at
FROM mcp_v6_oauth_families;

INSERT INTO mcp_oauth_token_grants (
  grant_id, family_id, access_token_hash, refresh_token_hash, scopes, created_at,
  access_expires_at, refresh_expires_at, access_revoked_at, refresh_used_at
)
SELECT
  grant_id, family_id, access_token_hash, refresh_token_hash, scopes, created_at,
  access_expires_at, refresh_expires_at, access_revoked_at, refresh_used_at
FROM mcp_v6_oauth_grants;

INSERT INTO mcp_write_operations (
  profile_id, connection_id, operation_id, input_hash, state, result_json,
  created_at, updated_at
)
SELECT
  profile_id, NULL, operation_id, input_hash, state, result_json,
  created_at, updated_at
FROM mcp_v6_write_operations;

DROP TABLE mcp_v6_write_operations;
DROP TABLE mcp_v6_personal_tokens;
DROP TABLE mcp_v6_oauth_codes;
DROP TABLE mcp_v6_oauth_families;
DROP TABLE mcp_v6_oauth_grants;

CREATE TABLE mcp_setup_transactions (
  transaction_id TEXT PRIMARY KEY NOT NULL,
  browser_token_hash TEXT NOT NULL CHECK (length(browser_token_hash) = 64),
  requested_workspaces TEXT NOT NULL,
  created_at TEXT NOT NULL,
  expires_at TEXT NOT NULL,
  consumed_at TEXT,
  committed_connection_id TEXT
    REFERENCES mcp_connections(connection_id)
    ON DELETE SET NULL
);

CREATE INDEX mcp_setup_transactions_expiry
  ON mcp_setup_transactions (expires_at);

CREATE TABLE mcp_setup_targets (
  transaction_id TEXT NOT NULL,
  workspace_key TEXT NOT NULL,
  workspace_label TEXT NOT NULL,
  display_order INTEGER NOT NULL DEFAULT 0,
  provider TEXT NOT NULL CHECK (provider IN ('dropbox', 'google-drive')),
  provider_account_id TEXT NOT NULL,
  target_key TEXT NOT NULL,
  provider_email TEXT,
  provider_name TEXT,
  dropbox_path TEXT,
  google_file_id TEXT,
  google_folder_id TEXT,
  google_file_name TEXT,
  daily_folder_id TEXT,
  time_zone TEXT NOT NULL,
  encrypted_refresh_token TEXT NOT NULL,
  verified_at TEXT NOT NULL,
  PRIMARY KEY (transaction_id, workspace_key),
  FOREIGN KEY (transaction_id)
    REFERENCES mcp_setup_transactions(transaction_id)
    ON DELETE CASCADE
);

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

CREATE TRIGGER mcp_revoke_empty_connection_after_member_revoke
AFTER UPDATE OF revoked_at ON mcp_connection_members
WHEN OLD.revoked_at IS NULL AND NEW.revoked_at IS NOT NULL
BEGIN
  UPDATE mcp_connections
  SET revoked_at = NEW.revoked_at, updated_at = NEW.revoked_at
  WHERE connection_id = NEW.connection_id
    AND revoked_at IS NULL
    AND NOT EXISTS (
      SELECT 1 FROM mcp_connection_members AS active_member
      WHERE active_member.connection_id = NEW.connection_id
        AND active_member.revoked_at IS NULL
    );
END;

CREATE TRIGGER mcp_revoke_connection_credentials_after_connection_revoke
AFTER UPDATE OF revoked_at ON mcp_connections
WHEN OLD.revoked_at IS NULL AND NEW.revoked_at IS NOT NULL
BEGIN
  UPDATE mcp_connection_members
  SET revoked_at = NEW.revoked_at
  WHERE connection_id = NEW.connection_id AND revoked_at IS NULL;

  UPDATE mcp_personal_tokens
  SET revoked_at = NEW.revoked_at
  WHERE connection_id = NEW.connection_id AND revoked_at IS NULL;

  UPDATE mcp_oauth_token_families
  SET revoked_at = NEW.revoked_at
  WHERE connection_id = NEW.connection_id AND revoked_at IS NULL;

  UPDATE mcp_oauth_authorization_codes
  SET used_at = NEW.revoked_at
  WHERE connection_id = NEW.connection_id AND used_at IS NULL;
END;
