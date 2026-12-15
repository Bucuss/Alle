-- 0009: MCP Events 扩展（SEP-3415）Poll + Webhook 投递
-- event_subscriptions：webhook 订阅（principal = api_key_id）。
-- secret 为客户端提供的 Standard Webhooks 签名密钥（whsec_...）：
-- 服务端每次投递都要用它做 HMAC 签名，无法只存哈希，故明文存 D1；
-- 它只能验证投递真伪，不能调用 Alle API，泄露影响限于伪造事件投递。
CREATE TABLE IF NOT EXISTS event_subscriptions (
  id TEXT PRIMARY KEY,
  api_key_id INTEGER NOT NULL,
  name TEXT NOT NULL,
  arguments_json TEXT NOT NULL,
  url TEXT NOT NULL,
  secret TEXT NOT NULL,
  prev_secret TEXT,
  prev_secret_expires_at TEXT,
  expires_at TEXT,
  verified_at TEXT,
  active INTEGER NOT NULL DEFAULT 1,
  last_delivery_at TEXT,
  last_error TEXT,
  failed_since TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  UNIQUE (api_key_id, url, name, arguments_json)
);
CREATE INDEX IF NOT EXISTS idx_event_subscriptions_key ON event_subscriptions(api_key_id);
CREATE INDEX IF NOT EXISTS idx_event_subscriptions_expires ON event_subscriptions(expires_at);

-- event_deliveries：webhook 投递 outbox（at-least-once，退避重试）
CREATE TABLE IF NOT EXISTS event_deliveries (
  id TEXT PRIMARY KEY,
  subscription_id TEXT NOT NULL,
  email_id INTEGER NOT NULL,
  payload_json TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'pending',
  attempts INTEGER NOT NULL DEFAULT 0,
  next_attempt_at TEXT NOT NULL,
  last_error TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  UNIQUE (subscription_id, email_id)
);
CREATE INDEX IF NOT EXISTS idx_event_deliveries_due ON event_deliveries(status, next_attempt_at);
CREATE INDEX IF NOT EXISTS idx_event_deliveries_sub ON event_deliveries(subscription_id, status, email_id);
