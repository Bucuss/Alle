// OAuth 2.1 入口：给不能配静态 API Key 请求头的 MCP 客户端（ChatGPT 插件等）。
// 按 MCP 授权规范：protected resource metadata + AS metadata + DCR + 授权码/PKCE(S256)。
// 权限范围锁死：token 只能订阅/读取 TEST_RECIPIENT 的邮件（enforcement 在 mcp.ts）。
// 现有 API Key 端点不变。code/token 只存 sha256 哈希。
import { createHash, randomBytes, timingSafeEqual } from 'crypto';

export const TEST_RECIPIENT = 'events-test@gear4ai.com';
export const OAUTH_SCOPE = 'alle:test-recipient';
/** 正式 scope：完整邮箱 MCP 访问，不做服务端限制（限制由客户端自选，用户 2026-12-16 拍板） */
export const FULL_SCOPE = 'alle:full';
export const SUPPORTED_SCOPES = [OAUTH_SCOPE, FULL_SCOPE];
const ACCESS_TTL_S = 3600;
const REFRESH_TTL_S = 30 * 24 * 3600;
const CODE_TTL_S = 300;
const PRINCIPAL_KEY_NAME: Record<string, string> = {
  [OAUTH_SCOPE]: 'oauth-test-recipient',
  [FULL_SCOPE]: 'oauth-full',
};

interface StmtLike {
  bind: (...args: unknown[]) => StmtLike;
  all: () => Promise<{ results: unknown[] }>;
  first: () => Promise<unknown>;
  run: () => Promise<{ meta?: { changes?: number } }>;
}
export interface OAuthEnv {
  DB: { prepare: (sql: string) => StmtLike };
  USERNAME?: string;
  PASSWORD?: string;
}
type Row = Record<string, unknown>;

export class OAuthError extends Error {
  status: number;
  error: string;
  constructor(status: number, error: string, message: string) {
    super(message);
    this.status = status;
    this.error = error;
  }
}
const bad = (error: string, msg: string) => new OAuthError(400, error, msg);

export function sha256Hex(s: string): string {
  return createHash('sha256').update(s).digest('hex');
}
function randomToken(prefix: string): string {
  return prefix + randomBytes(32).toString('base64url');
}
export function pkceChallenge(verifier: string): string {
  return createHash('sha256').update(verifier).digest('base64url');
}
function constantTimeEqual(a: string, b: string): boolean {
  const ba = Buffer.from(a);
  const bb = Buffer.from(b);
  if (ba.length !== bb.length) return false;
  return timingSafeEqual(ba, bb);
}

// ---------- metadata ----------

export function protectedResourceMetadata(origin: string) {
  return {
    resource: `${origin}/api/mcp`,
    authorization_servers: [origin],
    scopes_supported: SUPPORTED_SCOPES,
    bearer_methods_supported: ['header'],
  };
}

export function authorizationServerMetadata(origin: string) {
  return {
    issuer: origin,
    authorization_endpoint: `${origin}/api/oauth/authorize`,
    token_endpoint: `${origin}/api/oauth/token`,
    registration_endpoint: `${origin}/api/oauth/register`,
    response_types_supported: ['code'],
    grant_types_supported: ['authorization_code', 'refresh_token'],
    code_challenge_methods_supported: ['S256'],
    token_endpoint_auth_methods_supported: ['none'],
    scopes_supported: SUPPORTED_SCOPES,
    authorization_response_iss_parameter_supported: true,
  };
}

// ---------- 动态客户端注册 ----------

function validateRedirectUri(uri: unknown): string {
  if (typeof uri !== 'string' || !uri) throw bad('invalid_redirect_uri', 'redirect_uri 必填');
  let u: URL;
  try {
    u = new URL(uri);
  } catch {
    throw bad('invalid_redirect_uri', `redirect_uri 不是合法 URL: ${uri}`);
  }
  const isLocalhost = u.hostname === 'localhost' || u.hostname === '127.0.0.1';
  if (u.protocol !== 'https:' && !(isLocalhost && u.protocol === 'http:')) {
    throw bad('invalid_redirect_uri', 'redirect_uri 必须 https（localhost 可 http）');
  }
  if (u.hash) throw bad('invalid_redirect_uri', 'redirect_uri 不能带 fragment');
  return uri;
}

export async function registerClient(env: OAuthEnv, body: Record<string, unknown>, nowS: number) {
  const uris = body.redirect_uris;
  if (!Array.isArray(uris) || uris.length === 0 || uris.length > 10) {
    throw bad('invalid_redirect_uri', 'redirect_uris 必须是 1-10 个 URL 的数组');
  }
  const redirectUris = uris.map(validateRedirectUri);
  // 防滥用：每小时最多注册 20 个客户端
  const recent = (await env.DB.prepare(
    'SELECT COUNT(*) AS n FROM oauth_clients WHERE created_at > ?',
  )
    .bind(nowS - 3600)
    .first()) as Row | null;
  if (Number(recent?.n ?? 0) >= 20) {
    throw new OAuthError(429, 'too_many_registrations', '注册太频繁，稍后再试');
  }
  const clientId = 'oc_' + randomBytes(18).toString('base64url');
  const clientName = typeof body.client_name === 'string' ? body.client_name.slice(0, 100) : '';
  await env.DB.prepare(
    'INSERT INTO oauth_clients (client_id, client_name, redirect_uris, created_at) VALUES (?, ?, ?, ?)',
  )
    .bind(clientId, clientName, JSON.stringify(redirectUris), nowS)
    .run();
  return {
    client_id: clientId,
    client_name: clientName,
    redirect_uris: redirectUris,
    grant_types: ['authorization_code', 'refresh_token'],
    response_types: ['code'],
    token_endpoint_auth_method: 'none',
    scope: SUPPORTED_SCOPES.join(' '),
  };
}

async function getClient(env: OAuthEnv, clientId: string): Promise<Row | null> {
  return (await env.DB.prepare('SELECT * FROM oauth_clients WHERE client_id = ?')
    .bind(clientId)
    .first()) as Row | null;
}

// ---------- 授权请求校验 ----------

export interface AuthorizeParams {
  clientId: string;
  clientName: string;
  redirectUri: string;
  state: string | null;
  codeChallenge: string;
  scope: string;
  resource: string | null;
}

export async function validateAuthorizeParams(
  env: OAuthEnv,
  q: Record<string, string | undefined>,
): Promise<AuthorizeParams> {
  const clientId = q.client_id || '';
  const client = clientId ? await getClient(env, clientId) : null;
  if (!client) throw bad('invalid_client', '未知 client_id（先走动态注册）');
  const redirectUri = q.redirect_uri || '';
  const registered = JSON.parse(String(client.redirect_uris)) as string[];
  if (!registered.includes(redirectUri)) {
    throw bad('invalid_redirect_uri', 'redirect_uri 与注册不一致');
  }
  if (q.response_type !== 'code') throw bad('unsupported_response_type', '只支持 response_type=code');
  if (!q.code_challenge || q.code_challenge_method !== 'S256') {
    throw bad('invalid_request', '必须带 PKCE code_challenge（S256）');
  }
  const requested = (q.scope || OAUTH_SCOPE).trim().split(/\s+/).filter(Boolean);
  if (requested.some((s) => !SUPPORTED_SCOPES.includes(s))) {
    throw bad('invalid_scope', `只支持 scope: ${SUPPORTED_SCOPES.join(' / ')}`);
  }
  // 同时请求两个 scope 时按正式 scope 授予（同意页明示）；未请求默认测试 scope
  const scope = requested.includes(FULL_SCOPE) ? FULL_SCOPE : OAUTH_SCOPE;
  return {
    clientId,
    clientName: String(client.client_name || ''),
    redirectUri,
    state: q.state || null,
    codeChallenge: q.code_challenge,
    scope,
    resource: q.resource || null,
  };
}

export function redirectWithParams(redirectUri: string, params: Record<string, string | null>): string {
  const u = new URL(redirectUri);
  for (const [k, v] of Object.entries(params)) {
    if (v !== null) u.searchParams.set(k, v);
  }
  return u.toString();
}

// ---------- principal ----------

/** OAuth token 的 principal：一行专用 api_keys（随机未知 key），在 UI 吊销它即断 OAuth。 */
async function ensurePrincipal(env: OAuthEnv, scope: string): Promise<number> {
  const keyName = PRINCIPAL_KEY_NAME[scope] || PRINCIPAL_KEY_NAME[OAUTH_SCOPE];
  const row = (await env.DB.prepare(
    'SELECT id FROM api_keys WHERE name = ? AND revoked = 0 ORDER BY id LIMIT 1',
  )
    .bind(keyName)
    .first()) as Row | null;
  if (row) return Number(row.id);
  const raw = 'ak_' + randomBytes(24).toString('base64url');
  const res = await env.DB.prepare(
    'INSERT INTO api_keys (name, key_prefix, key_hash, created_at, revoked) VALUES (?, ?, ?, ?, 0)',
  )
    .bind(keyName, raw.slice(0, 11), sha256Hex(raw), new Date().toISOString())
    .run();
  void res;
  const created = (await env.DB.prepare(
    'SELECT id FROM api_keys WHERE name = ? AND revoked = 0 ORDER BY id LIMIT 1',
  )
    .bind(keyName)
    .first()) as Row | null;
  if (!created) throw new Error('创建 OAuth principal 失败');
  return Number(created.id);
}

// ---------- code / token ----------

export async function issueCode(env: OAuthEnv, p: AuthorizeParams, nowS: number): Promise<string> {
  const code = randomToken('oac_');
  await env.DB.prepare(
    `INSERT INTO oauth_codes (code_hash, client_id, redirect_uri, code_challenge, scope, resource, expires_at, used)
     VALUES (?, ?, ?, ?, ?, ?, ?, 0)`,
  )
    .bind(sha256Hex(code), p.clientId, p.redirectUri, p.codeChallenge, p.scope, p.resource, nowS + CODE_TTL_S)
    .run();
  return code;
}

async function issueTokens(
  env: OAuthEnv,
  clientId: string,
  apiKeyId: number,
  scope: string,
  resource: string | null,
  nowS: number,
) {
  const access = randomToken('oat_');
  const refresh = randomToken('ort_');
  const insert =
    'INSERT INTO oauth_tokens (token_hash, kind, client_id, api_key_id, scope, resource, expires_at, revoked, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, 0, ?)';
  await env.DB.prepare(insert)
    .bind(sha256Hex(access), 'access', clientId, apiKeyId, scope, resource, nowS + ACCESS_TTL_S, nowS)
    .run();
  await env.DB.prepare(insert)
    .bind(sha256Hex(refresh), 'refresh', clientId, apiKeyId, scope, resource, nowS + REFRESH_TTL_S, nowS)
    .run();
  return {
    access_token: access,
    token_type: 'Bearer',
    expires_in: ACCESS_TTL_S,
    refresh_token: refresh,
    scope,
  };
}

export async function exchangeCode(
  env: OAuthEnv,
  form: Record<string, string | undefined>,
  nowS: number,
) {
  const code = form.code || '';
  const row = (await env.DB.prepare('SELECT * FROM oauth_codes WHERE code_hash = ?')
    .bind(sha256Hex(code))
    .first()) as Row | null;
  if (!row || Number(row.used) === 1 || Number(row.expires_at) < nowS) {
    throw bad('invalid_grant', '授权码无效或已过期');
  }
  // 先标记已用（单次），再校验其余绑定，失败也不给重试机会
  await env.DB.prepare('UPDATE oauth_codes SET used = 1 WHERE code_hash = ?')
    .bind(sha256Hex(code))
    .run();
  if (form.client_id !== String(row.client_id)) throw bad('invalid_grant', 'client_id 不一致');
  if (form.redirect_uri !== String(row.redirect_uri)) throw bad('invalid_grant', 'redirect_uri 不一致');
  const verifier = form.code_verifier || '';
  if (!verifier || !constantTimeEqual(pkceChallenge(verifier), String(row.code_challenge))) {
    throw bad('invalid_grant', 'PKCE 校验失败');
  }
  const apiKeyId = await ensurePrincipal(env, String(row.scope));
  return issueTokens(env, String(row.client_id), apiKeyId, String(row.scope), (row.resource as string) || null, nowS);
}

export async function refreshTokens(
  env: OAuthEnv,
  form: Record<string, string | undefined>,
  nowS: number,
) {
  const token = form.refresh_token || '';
  const row = (await env.DB.prepare(
    "SELECT * FROM oauth_tokens WHERE token_hash = ? AND kind = 'refresh'",
  )
    .bind(sha256Hex(token))
    .first()) as Row | null;
  if (!row || Number(row.revoked) === 1 || Number(row.expires_at) < nowS) {
    throw bad('invalid_grant', 'refresh token 无效或已过期');
  }
  if (form.client_id && form.client_id !== String(row.client_id)) {
    throw bad('invalid_grant', 'client_id 不一致');
  }
  // 轮换：旧 refresh 立即吊销
  await env.DB.prepare('UPDATE oauth_tokens SET revoked = 1 WHERE token_hash = ?')
    .bind(sha256Hex(token))
    .run();
  return issueTokens(
    env,
    String(row.client_id),
    Number(row.api_key_id),
    String(row.scope),
    (row.resource as string) || null,
    nowS,
  );
}

/** MCP 鉴权：验证 access token，principal 的 api_keys 行被吊销则失效。 */
export async function verifyAccessToken(
  env: OAuthEnv,
  raw: string,
  nowS: number,
): Promise<{ apiKeyId: number; scope: string } | null> {
  if (!raw.startsWith('oat_')) return null;
  const row = (await env.DB.prepare(
    `SELECT t.api_key_id, t.scope, t.expires_at, t.revoked
     FROM oauth_tokens t JOIN api_keys k ON k.id = t.api_key_id
     WHERE t.token_hash = ? AND t.kind = 'access' AND k.revoked = 0`,
  )
    .bind(sha256Hex(raw))
    .first()) as Row | null;
  if (!row || Number(row.revoked) === 1 || Number(row.expires_at) < nowS) return null;
  return { apiKeyId: Number(row.api_key_id), scope: String(row.scope) };
}
