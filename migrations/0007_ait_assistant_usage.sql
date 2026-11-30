CREATE TABLE ait_assistant_usage (
  day TEXT NOT NULL,
  account_id TEXT NOT NULL,
  requests INTEGER NOT NULL,
  lease TEXT,
  lease_until INTEGER NOT NULL,
  PRIMARY KEY (day, account_id)
);

CREATE INDEX ait_assistant_active_account ON ait_assistant_usage (account_id, lease_until);
