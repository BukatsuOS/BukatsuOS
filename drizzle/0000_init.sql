-- BukatsuOS initial Cloudflare D1 migration (SQLite + FTS5)
-- Strictly mirrors src/db/schema.ts

PRAGMA foreign_keys = ON;

CREATE TABLE IF NOT EXISTS users (
  id TEXT PRIMARY KEY NOT NULL,
  login_id TEXT NOT NULL,
  password_hash TEXT,
  handle TEXT NOT NULL,
  role TEXT NOT NULL DEFAULT 'member' CHECK (role IN ('advisor', 'officer', 'member', 'alumni')),
  grade INTEGER,
  graduation_year INTEGER,
  team TEXT,
  github_username TEXT,
  avatar_url TEXT,
  status TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'alumni', 'suspended')),
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  updated_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
);
CREATE UNIQUE INDEX IF NOT EXISTS users_login_id_uidx ON users (login_id);
CREATE INDEX IF NOT EXISTS users_role_status_idx ON users (role, status);

CREATE TABLE IF NOT EXISTS user_passkeys (
  id TEXT PRIMARY KEY NOT NULL,
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  public_key TEXT NOT NULL,
  counter INTEGER NOT NULL DEFAULT 0,
  transports TEXT,
  device_label TEXT,
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  last_used_at TEXT
);
CREATE INDEX IF NOT EXISTS user_passkeys_user_idx ON user_passkeys (user_id);

CREATE TABLE IF NOT EXISTS oauth_accounts (
  id TEXT PRIMARY KEY NOT NULL,
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  provider TEXT NOT NULL,
  provider_account_id TEXT NOT NULL,
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
);
CREATE UNIQUE INDEX IF NOT EXISTS oauth_accounts_provider_account_uidx ON oauth_accounts (provider, provider_account_id);
CREATE INDEX IF NOT EXISTS oauth_accounts_user_idx ON oauth_accounts (user_id);

CREATE TABLE IF NOT EXISTS invite_links (
  id TEXT PRIMARY KEY NOT NULL,
  token_hash TEXT NOT NULL,
  role TEXT NOT NULL DEFAULT 'member' CHECK (role IN ('advisor', 'officer', 'member', 'alumni')),
  max_uses INTEGER NOT NULL DEFAULT 1,
  used_count INTEGER NOT NULL DEFAULT 0,
  expires_at TEXT NOT NULL,
  created_by TEXT NOT NULL REFERENCES users(id),
  revoked_at TEXT,
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
);
CREATE UNIQUE INDEX IF NOT EXISTS invite_links_token_hash_uidx ON invite_links (token_hash);

CREATE TABLE IF NOT EXISTS pii_categories (
  id TEXT PRIMARY KEY NOT NULL,
  label TEXT NOT NULL,
  description TEXT,
  sensitivity TEXT NOT NULL CHECK (sensitivity IN ('public', 'restricted', 'confidential')),
  encrypt_at_rest INTEGER NOT NULL DEFAULT 1,
  allowed_roles TEXT NOT NULL,
  include_in_dlp_name_guard INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  updated_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
);

CREATE TABLE IF NOT EXISTS member_pii_fields (
  id TEXT PRIMARY KEY NOT NULL,
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  category_id TEXT NOT NULL REFERENCES pii_categories(id),
  field_key TEXT NOT NULL,
  field_label TEXT NOT NULL,
  ciphertext TEXT NOT NULL,
  key_version INTEGER NOT NULL DEFAULT 1,
  updated_by TEXT NOT NULL REFERENCES users(id),
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  updated_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
);
CREATE UNIQUE INDEX IF NOT EXISTS member_pii_fields_user_cat_key_uidx ON member_pii_fields (user_id, category_id, field_key);
CREATE INDEX IF NOT EXISTS member_pii_fields_category_idx ON member_pii_fields (category_id);

CREATE TABLE IF NOT EXISTS pii_category_grants (
  id TEXT PRIMARY KEY NOT NULL,
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  category_id TEXT NOT NULL REFERENCES pii_categories(id) ON DELETE CASCADE,
  can_read INTEGER NOT NULL DEFAULT 1,
  can_write INTEGER NOT NULL DEFAULT 0,
  granted_by TEXT NOT NULL REFERENCES users(id),
  expires_at TEXT,
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
);
CREATE UNIQUE INDEX IF NOT EXISTS pii_category_grants_user_cat_uidx ON pii_category_grants (user_id, category_id);

CREATE TABLE IF NOT EXISTS audit_logs (
  id TEXT PRIMARY KEY NOT NULL,
  actor_id TEXT REFERENCES users(id) ON DELETE SET NULL,
  action TEXT NOT NULL,
  target_type TEXT NOT NULL,
  target_id TEXT,
  category_id TEXT,
  metadata_json TEXT,
  ip_hash TEXT,
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
);
CREATE INDEX IF NOT EXISTS audit_logs_actor_created_idx ON audit_logs (actor_id, created_at);
CREATE INDEX IF NOT EXISTS audit_logs_action_created_idx ON audit_logs (action, created_at);

CREATE TABLE IF NOT EXISTS github_repos (
  id TEXT PRIMARY KEY NOT NULL,
  github_repo_id INTEGER NOT NULL,
  owner TEXT NOT NULL,
  name TEXT NOT NULL,
  full_name TEXT NOT NULL,
  description TEXT,
  is_private INTEGER NOT NULL DEFAULT 0,
  default_branch TEXT NOT NULL DEFAULT 'main',
  html_url TEXT NOT NULL,
  open_issues_count INTEGER NOT NULL DEFAULT 0,
  open_prs_count INTEGER NOT NULL DEFAULT 0,
  last_pushed_at TEXT,
  synced_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
);
CREATE UNIQUE INDEX IF NOT EXISTS github_repos_github_id_uidx ON github_repos (github_repo_id);
CREATE UNIQUE INDEX IF NOT EXISTS github_repos_full_name_uidx ON github_repos (full_name);

CREATE TABLE IF NOT EXISTS github_items (
  id TEXT PRIMARY KEY NOT NULL,
  repo_id TEXT NOT NULL REFERENCES github_repos(id) ON DELETE CASCADE,
  github_item_id INTEGER NOT NULL,
  item_type TEXT NOT NULL CHECK (item_type IN ('issue', 'pull_request')),
  number INTEGER NOT NULL,
  title TEXT NOT NULL,
  state TEXT NOT NULL CHECK (state IN ('open', 'closed', 'merged')),
  author_login TEXT,
  assignee_logins_json TEXT NOT NULL DEFAULT '[]',
  labels_json TEXT NOT NULL DEFAULT '[]',
  html_url TEXT NOT NULL,
  github_updated_at TEXT NOT NULL,
  closed_at TEXT,
  synced_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
);
CREATE UNIQUE INDEX IF NOT EXISTS github_items_repo_type_num_uidx ON github_items (repo_id, item_type, number);
CREATE INDEX IF NOT EXISTS github_items_repo_state_idx ON github_items (repo_id, state);

CREATE TABLE IF NOT EXISTS github_commits (
  id TEXT PRIMARY KEY NOT NULL,
  repo_id TEXT NOT NULL REFERENCES github_repos(id) ON DELETE CASCADE,
  sha TEXT NOT NULL,
  message_headline TEXT NOT NULL,
  author_login TEXT,
  committed_at TEXT NOT NULL,
  html_url TEXT NOT NULL
);
CREATE UNIQUE INDEX IF NOT EXISTS github_commits_repo_sha_uidx ON github_commits (repo_id, sha);
CREATE INDEX IF NOT EXISTS github_commits_repo_time_idx ON github_commits (repo_id, committed_at);

CREATE TABLE IF NOT EXISTS club_events (
  id TEXT PRIMARY KEY NOT NULL,
  slug TEXT NOT NULL,
  title TEXT NOT NULL,
  description TEXT,
  due_date TEXT,
  status TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('planning', 'active', 'completed', 'archived')),
  created_by TEXT NOT NULL REFERENCES users(id),
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  updated_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
);
CREATE UNIQUE INDEX IF NOT EXISTS club_events_slug_uidx ON club_events (slug);

CREATE TABLE IF NOT EXISTS event_repo_links (
  id TEXT PRIMARY KEY NOT NULL,
  event_id TEXT NOT NULL REFERENCES club_events(id) ON DELETE CASCADE,
  repo_id TEXT NOT NULL REFERENCES github_repos(id) ON DELETE CASCADE,
  label_filter TEXT,
  weight INTEGER NOT NULL DEFAULT 1,
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
);
CREATE UNIQUE INDEX IF NOT EXISTS event_repo_links_event_repo_uidx ON event_repo_links (event_id, repo_id);

CREATE TABLE IF NOT EXISTS workspaces (
  id TEXT PRIMARY KEY NOT NULL,
  title TEXT NOT NULL,
  scope TEXT NOT NULL DEFAULT 'personal' CHECK (scope IN ('personal', 'shared')),
  context_sensitivity TEXT NOT NULL DEFAULT 'internal_club' CHECK (context_sensitivity IN ('public', 'internal_club')),
  owner_id TEXT NOT NULL REFERENCES users(id),
  project_repo_id TEXT REFERENCES github_repos(id) ON DELETE SET NULL,
  archived_at TEXT,
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  updated_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
);
CREATE INDEX IF NOT EXISTS workspaces_owner_idx ON workspaces (owner_id);

CREATE TABLE IF NOT EXISTS workspace_members (
  workspace_id TEXT NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  member_role TEXT NOT NULL DEFAULT 'editor' CHECK (member_role IN ('owner', 'editor', 'viewer')),
  joined_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  PRIMARY KEY (workspace_id, user_id)
);

CREATE TABLE IF NOT EXISTS workspace_messages (
  id TEXT PRIMARY KEY NOT NULL,
  workspace_id TEXT NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
  sender_id TEXT REFERENCES users(id) ON DELETE SET NULL,
  role TEXT NOT NULL CHECK (role IN ('user', 'assistant', 'tool', 'system')),
  content TEXT NOT NULL,
  provider_id TEXT,
  model_id TEXT,
  used_byok INTEGER NOT NULL DEFAULT 0,
  tokens_used INTEGER,
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
);
CREATE INDEX IF NOT EXISTS workspace_messages_ws_created_idx ON workspace_messages (workspace_id, created_at);

CREATE TABLE IF NOT EXISTS outputs (
  id TEXT PRIMARY KEY NOT NULL,
  workspace_id TEXT REFERENCES workspaces(id) ON DELETE SET NULL,
  title TEXT NOT NULL,
  content_md TEXT NOT NULL,
  output_type TEXT NOT NULL DEFAULT 'document' CHECK (output_type IN ('document', 'summary', 'report', 'checklist')),
  visibility TEXT NOT NULL DEFAULT 'club' CHECK (visibility IN ('private', 'workspace', 'club', 'public_link')),
  share_slug TEXT,
  created_by TEXT NOT NULL REFERENCES users(id),
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  updated_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
);
CREATE UNIQUE INDEX IF NOT EXISTS outputs_share_slug_uidx ON outputs (share_slug);
CREATE INDEX IF NOT EXISTS outputs_visibility_created_idx ON outputs (visibility, created_at);

CREATE TABLE IF NOT EXISTS knowledge_docs (
  id TEXT PRIMARY KEY NOT NULL,
  slug TEXT NOT NULL,
  title TEXT NOT NULL,
  body_md TEXT NOT NULL,
  tags_json TEXT NOT NULL DEFAULT '[]',
  sensitivity TEXT NOT NULL DEFAULT 'internal_club' CHECK (sensitivity IN ('public', 'internal_club')),
  status TEXT NOT NULL DEFAULT 'published' CHECK (status IN ('draft', 'published', 'archived')),
  author_id TEXT NOT NULL REFERENCES users(id),
  updated_by TEXT NOT NULL REFERENCES users(id),
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  updated_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
);
CREATE UNIQUE INDEX IF NOT EXISTS knowledge_docs_slug_uidx ON knowledge_docs (slug);
CREATE INDEX IF NOT EXISTS knowledge_docs_status_sensitivity_idx ON knowledge_docs (status, sensitivity);

-- FTS5 full-text search index for Club Knowledge Base (zero Vectorize/external DB required)
CREATE VIRTUAL TABLE IF NOT EXISTS knowledge_docs_fts USING fts5(
  title,
  body_md,
  tags_json,
  content='knowledge_docs',
  content_rowid='rowid',
  tokenize='unicode61'
);

CREATE TRIGGER IF NOT EXISTS knowledge_docs_ai AFTER INSERT ON knowledge_docs BEGIN
  INSERT INTO knowledge_docs_fts(rowid, title, body_md, tags_json)
  VALUES (new.rowid, new.title, new.body_md, new.tags_json);
END;

CREATE TRIGGER IF NOT EXISTS knowledge_docs_ad AFTER DELETE ON knowledge_docs BEGIN
  INSERT INTO knowledge_docs_fts(knowledge_docs_fts, rowid, title, body_md, tags_json)
  VALUES ('delete', old.rowid, old.title, old.body_md, old.tags_json);
END;

CREATE TRIGGER IF NOT EXISTS knowledge_docs_au AFTER UPDATE ON knowledge_docs BEGIN
  INSERT INTO knowledge_docs_fts(knowledge_docs_fts, rowid, title, body_md, tags_json)
  VALUES ('delete', old.rowid, old.title, old.body_md, old.tags_json);
  INSERT INTO knowledge_docs_fts(rowid, title, body_md, tags_json)
  VALUES (new.rowid, new.title, new.body_md, new.tags_json);
END;

CREATE TABLE IF NOT EXISTS gatekeeper_approvals (
  id TEXT PRIMARY KEY NOT NULL,
  workspace_id TEXT NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
  message_id TEXT REFERENCES workspace_messages(id) ON DELETE SET NULL,
  requested_by TEXT NOT NULL REFERENCES users(id),
  tool_name TEXT NOT NULL CHECK (tool_name IN ('propose_output', 'propose_knowledge_draft')),
  payload_json TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'approved', 'rejected', 'expired')),
  reviewed_by TEXT REFERENCES users(id),
  review_note TEXT,
  result_entity_id TEXT,
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  reviewed_at TEXT
);
CREATE INDEX IF NOT EXISTS gatekeeper_approvals_ws_status_idx ON gatekeeper_approvals (workspace_id, status);

CREATE TABLE IF NOT EXISTS user_ai_keys (
  id TEXT PRIMARY KEY NOT NULL,
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  provider_id TEXT NOT NULL,
  encrypted_api_key TEXT NOT NULL,
  key_version INTEGER NOT NULL DEFAULT 1,
  label TEXT,
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  updated_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
);
CREATE UNIQUE INDEX IF NOT EXISTS user_ai_keys_user_provider_uidx ON user_ai_keys (user_id, provider_id);

CREATE TABLE IF NOT EXISTS extension_settings (
  extension_id TEXT PRIMARY KEY NOT NULL,
  kind TEXT NOT NULL CHECK (kind IN ('ai', 'auth', 'storage', 'search', 'notification', 'mcp')),
  enabled INTEGER NOT NULL DEFAULT 0,
  config_json TEXT NOT NULL DEFAULT '{}',
  updated_by TEXT REFERENCES users(id) ON DELETE SET NULL,
  updated_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
);
