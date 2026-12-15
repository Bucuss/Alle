// OAuth 2.1 入口本地测试：node scripts/test-oauth.mjs
import { DatabaseSync } from 'node:sqlite';
import { readFileSync } from 'node:fs';
import { randomBytes } from 'node:crypto';
import assert from 'node:assert/strict';
import * as oa from '../src/lib/mcp/oauth.ts';

let passed = 0;
async function test(name, fn) {
  await fn();
  passed++;
  console.log(`ok - ${name}`);
}

function makeEnv() {
  const db = new DatabaseSync(':memory:');
  db.exec(`CREATE TABLE api_keys (
    id INTEGER PRIMARY KEY AUTOINCREMENT, name TEXT NOT NULL, key_prefix TEXT NOT NULL,
    key_hash TEXT NOT NULL UNIQUE, created_at TEXT NOT NULL, last_used_at TEXT,
    revoked INTEGER NOT NULL DEFAULT 0
  );`);
  db.exec(readFileSync(new URL('../migrations/0010_oauth.sql', import.meta.url), 'utf8'));
  const DB = {
    prepare(sql) {
      const stmt = db.prepare(sql);
      let args = [];
      const self = {
        bind(...a) { args = a; return self; },
        async all() { return { results: stmt.all(...args) }; },
        async first() { return stmt.get(...args) ?? null; },
        async run() { const info = stmt.run(...args); return { meta: { changes: Number(info.changes) } }; },
      };
      return self;
    },
  };
  return { env: { DB }, db };
}

const NOW = 1_800_000_000;
const REDIRECT = 'https://chatgpt.com/connector/oauth/test-callback';

await test('metadata 形状', () => {
  const pr = oa.protectedResourceMetadata('https://alle.example');
  assert.equal(pr.resource, 'https://alle.example/api/mcp');
  assert.deepEqual(pr.authorization_servers, ['https://alle.example']);
  const as = oa.authorizationServerMetadata('https://alle.example');
  assert.deepEqual(as.code_challenge_methods_supported, ['S256']);
  assert.ok(as.registration_endpoint.endsWith('/api/oauth/register'));
});

await test('DCR 注册 + redirect_uri 校验', async () => {
  const { env } = makeEnv();
  const c = await oa.registerClient(env, { redirect_uris: [REDIRECT], client_name: 'ChatGPT' }, NOW);
  assert.ok(c.client_id.startsWith('oc_'));
  await assert.rejects(
    oa.registerClient(env, { redirect_uris: ['http://evil.example/cb'] }, NOW),
    (e) => e.error === 'invalid_redirect_uri',
  );
  await assert.rejects(oa.registerClient(env, { redirect_uris: [] }, NOW));
});

await test('全流程：authorize 校验 -> code -> token -> verify -> refresh 轮换', async () => {
  const { env } = makeEnv();
  const c = await oa.registerClient(env, { redirect_uris: [REDIRECT], client_name: 'ChatGPT' }, NOW);
  const verifier = randomBytes(32).toString('base64url');
  const q = {
    client_id: c.client_id,
    redirect_uri: REDIRECT,
    response_type: 'code',
    code_challenge: oa.pkceChallenge(verifier),
    code_challenge_method: 'S256',
    scope: oa.OAUTH_SCOPE,
    state: 'xyz',
    resource: 'https://alle.example/api/mcp',
  };
  const params = await oa.validateAuthorizeParams(env, q);
  assert.equal(params.scope, oa.OAUTH_SCOPE);

  // 错误 redirect / scope / 无 PKCE 都拒
  await assert.rejects(oa.validateAuthorizeParams(env, { ...q, redirect_uri: 'https://chatgpt.com/other' }));
  await assert.rejects(oa.validateAuthorizeParams(env, { ...q, scope: 'alle:all' }));
  await assert.rejects(oa.validateAuthorizeParams(env, { ...q, code_challenge_method: 'plain' }));

  const code = await oa.issueCode(env, params, NOW);
  const tokens = await oa.exchangeCode(env, {
    code, client_id: c.client_id, redirect_uri: REDIRECT, code_verifier: verifier,
  }, NOW);
  assert.ok(tokens.access_token.startsWith('oat_'));
  assert.equal(tokens.expires_in, 3600);

  const verified = await oa.verifyAccessToken(env, tokens.access_token, NOW);
  assert.ok(verified && verified.apiKeyId > 0);
  assert.equal(await oa.verifyAccessToken(env, tokens.access_token, NOW + 7200), null); // 过期
  assert.equal(await oa.verifyAccessToken(env, 'oat_bogus', NOW), null);

  // code 单次使用
  await assert.rejects(oa.exchangeCode(env, {
    code, client_id: c.client_id, redirect_uri: REDIRECT, code_verifier: verifier,
  }, NOW));

  // refresh 轮换：旧的失效
  const t2 = await oa.refreshTokens(env, { refresh_token: tokens.refresh_token, client_id: c.client_id }, NOW);
  assert.ok(t2.access_token !== tokens.access_token);
  await assert.rejects(oa.refreshTokens(env, { refresh_token: tokens.refresh_token }, NOW));
});

await test('PKCE 错误 verifier 拒绝且 code 作废', async () => {
  const { env } = makeEnv();
  const c = await oa.registerClient(env, { redirect_uris: [REDIRECT] }, NOW);
  const verifier = randomBytes(32).toString('base64url');
  const params = await oa.validateAuthorizeParams(env, {
    client_id: c.client_id, redirect_uri: REDIRECT, response_type: 'code',
    code_challenge: oa.pkceChallenge(verifier), code_challenge_method: 'S256',
  });
  const code = await oa.issueCode(env, params, NOW);
  await assert.rejects(oa.exchangeCode(env, {
    code, client_id: c.client_id, redirect_uri: REDIRECT, code_verifier: 'wrong-verifier',
  }, NOW));
  await assert.rejects(oa.exchangeCode(env, {
    code, client_id: c.client_id, redirect_uri: REDIRECT, code_verifier: verifier,
  }, NOW));
});

await test('吊销 principal api_keys 行后 token 失效', async () => {
  const { env, db } = makeEnv();
  const c = await oa.registerClient(env, { redirect_uris: [REDIRECT] }, NOW);
  const verifier = randomBytes(32).toString('base64url');
  const params = await oa.validateAuthorizeParams(env, {
    client_id: c.client_id, redirect_uri: REDIRECT, response_type: 'code',
    code_challenge: oa.pkceChallenge(verifier), code_challenge_method: 'S256',
  });
  const code = await oa.issueCode(env, params, NOW);
  const tokens = await oa.exchangeCode(env, {
    code, client_id: c.client_id, redirect_uri: REDIRECT, code_verifier: verifier,
  }, NOW);
  db.exec("UPDATE api_keys SET revoked = 1 WHERE name = 'oauth-test-recipient'");
  assert.equal(await oa.verifyAccessToken(env, tokens.access_token, NOW), null);
});

console.log(`${passed} tests passed`);

await test('alle:full scope：授予正式 scope、principal 独立、默认仍是测试 scope', async () => {
  const { env, db } = makeEnv();
  const c = await oa.registerClient(env, { redirect_uris: [REDIRECT] }, NOW);
  const verifier = randomBytes(32).toString('base64url');
  const base = {
    client_id: c.client_id, redirect_uri: REDIRECT, response_type: 'code',
    code_challenge: oa.pkceChallenge(verifier), code_challenge_method: 'S256',
  };
  assert.equal((await oa.validateAuthorizeParams(env, base)).scope, oa.OAUTH_SCOPE);
  const full = await oa.validateAuthorizeParams(env, { ...base, scope: oa.FULL_SCOPE });
  assert.equal(full.scope, oa.FULL_SCOPE);
  assert.equal(
    (await oa.validateAuthorizeParams(env, { ...base, scope: `${oa.OAUTH_SCOPE} ${oa.FULL_SCOPE}` })).scope,
    oa.FULL_SCOPE,
  );
  const code = await oa.issueCode(env, full, NOW);
  const tokens = await oa.exchangeCode(env, {
    code, client_id: c.client_id, redirect_uri: REDIRECT, code_verifier: verifier,
  }, NOW);
  assert.equal(tokens.scope, oa.FULL_SCOPE);
  const verified = await oa.verifyAccessToken(env, tokens.access_token, NOW);
  assert.equal(verified.scope, oa.FULL_SCOPE);
  const names = db.prepare('SELECT name FROM api_keys').all().map((r) => r.name);
  assert.deepEqual(names, ['oauth-full']);
});
