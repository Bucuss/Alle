-- OAuth 2.1 入口（给 ChatGPT 等不能配静态 API Key 的 MCP 客户端）
-- 权限范围锁死在测试收件地址，见 src/lib/mcp/oauth.ts 的 TEST_RECIPIENT。
-- code/token 只存 sha256 哈希。

CREATE TABLE IF NOT EXISTS oauth_clients (
  client_id TEXT PRIMARY KEY,
  client_name TEXT NOT NULL DEFAULT '',
  redirect_uris TEXT NOT NULL, -- JSON array
  created_at INTEGER NOT NULL -- epoch 秒
);

CREATE TABLE IF NOT EXISTS oauth_codes (
  code_hash TEXT PRIMARY KEY,
  client_id TEXT NOT NULL,
  redirect_uri TEXT NOT NULL,
  code_challenge TEXT NOT NULL,
  scope TEXT NOT NULL,
  resource TEXT,
  expires_at INTEGER NOT NULL, -- epoch 秒
  used INTEGER NOT NULL DEFAULT 0
);

CREATE TABLE IF NOT EXISTS oauth_tokens (
  token_hash TEXT PRIMARY KEY,
  kind TEXT NOT NULL, -- access | refresh
  client_id TEXT NOT NULL,
  api_key_id INTEGER NOT NULL, -- principal（api_keys 行，吊销该行即断 OAuth）
  scope TEXT NOT NULL,
  resource TEXT,
  expires_at INTEGER NOT NULL, -- epoch 秒
  revoked INTEGER NOT NULL DEFAULT 0,
  created_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_oauth_tokens_client ON oauth_tokens(client_id);
