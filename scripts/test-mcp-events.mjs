// MCP Events（SEP-3415）Poll + Webhook 本地测试
// 运行：node scripts/test-mcp-events.mjs
// 用 node:sqlite 造假 D1（prepare/bind/all/first/run 子集），fetch 注入桩。
import { DatabaseSync } from 'node:sqlite';
import { readFileSync } from 'node:fs';
import { createHmac, randomBytes } from 'node:crypto';
import assert from 'node:assert/strict';
import * as ev from '../src/lib/mcp/events.ts';

let passed = 0;
async function test(name, fn) {
  await fn();
  passed++;
  console.log(`ok - ${name}`);
}
async function rejectsCode(fn, code, check) {
  try {
    await fn();
  } catch (e) {
    assert.equal(e.code, code, `expected code ${code}, got ${e.code}: ${e.message}`);
    if (check) check(e);
    return;
  }
  assert.fail(`expected rejection with code ${code}`);
}

function makeEnv() {
  const db = new DatabaseSync(':memory:');
  db.exec(`CREATE TABLE email (
    id INTEGER PRIMARY KEY, message_id TEXT, from_address TEXT, from_name TEXT,
    to_address TEXT, recipient TEXT, title TEXT, body_text TEXT, body_html TEXT,
    sent_at TEXT, received_at TEXT, email_type TEXT, email_result TEXT,
    email_result_text TEXT, email_error TEXT, read_status INTEGER DEFAULT 0,
    category TEXT, direction TEXT DEFAULT 'inbound', spoof_suspect INTEGER DEFAULT 0
  );`);
  db.exec(readFileSync(new URL('../migrations/0009_mcp_events.sql', import.meta.url), 'utf8'));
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

const NOW = Date.parse('2026-12-16T00:00:00.000Z');
const iso = (ms) => new Date(ms).toISOString();
const testSecret = () => 'whsec_' + randomBytes(32).toString('base64');

function insertEmail(db, over = {}) {
  const e = {
    message_id: `<m${Math.random()}@x>`, from_address: 'alice@example.com', from_name: 'Alice',
    to_address: 'me@gear4ai.com', recipient: JSON.stringify([{ address: 'me@gear4ai.com' }]),
    title: 'Hello', received_at: iso(NOW), email_type: 'none',
    direction: 'inbound', spoof_suspect: 0, ...over,
  };
  const info = db.prepare(
    `INSERT INTO email (message_id,from_address,from_name,to_address,recipient,title,received_at,email_type,direction,spoof_suspect)
     VALUES (?,?,?,?,?,?,?,?,?,?)`,
  ).run(e.message_id, e.from_address, e.from_name, e.to_address, e.recipient, e.title, e.received_at, e.email_type, e.direction, e.spoof_suspect);
  return Number(info.lastInsertRowid);
}

// ---------- 纯函数 ----------

await test('cursor 编解码往返 + 非法 cursor 报错', () => {
  assert.equal(ev.decodeCursor(ev.encodeCursor(42)), 42);
  assert.equal(ev.decodeCursor(null), null);
  assert.throws(() => ev.decodeCursor('!!!not-a-cursor!!!'), (e) => e.code === -32602);
  assert.throws(() => ev.decodeCursor(ev.encodeCursor(-1).replace(/.$/, 'x')), (e) => e.code === -32602);
});

await test('secret 校验：whsec_ + 24-64 字节', () => {
  assert.equal(ev.decodeSecret(testSecret()).length, 32);
  for (const bad of ['nope', 'whsec_' + randomBytes(10).toString('base64'),
    'whsec_' + randomBytes(100).toString('base64'), 'whsec_!!!', 123]) {
    assert.throws(() => ev.decodeSecret(bad), (e) => e.code === -32602);
  }
});

await test('URL 校验：https + SSRF 字面量拦截', () => {
  assert.equal(ev.validateCallbackUrl('https://hooks.example.com/abc'), 'https://hooks.example.com/abc');
  assert.ok(ev.validateCallbackUrl('https://8.8.8.8/hook'));
  for (const bad of [
    'http://hooks.example.com/', 'https://localhost/hook', 'https://a.local/hook',
    'https://127.0.0.1/hook', 'https://10.0.0.5/hook', 'https://172.16.1.1/hook',
    'https://192.168.1.1/hook', 'https://169.254.169.254/latest', 'https://[::1]/hook',
    'https://[fd00::1]/hook', 'https://[fe80::1]/hook', 'https://[::ffff:127.0.0.1]/hook',
    'https://0.0.0.0/hook', 'https://intranet/hook', 'https://user:pass@hooks.example.com/',
    'not-a-url',
  ]) {
    assert.throws(() => ev.validateCallbackUrl(bad), (e) => e.code === -32602, bad);
  }
});

await test('签名可被标准算法（node:crypto HMAC）验证', async () => {
  const secret = testSecret();
  const body = JSON.stringify({ hello: 'world' });
  const sig = await ev.signPayload(secret, 'msg_123', 1739980800, body);
  const expected = 'v1,' + createHmac('sha256', Buffer.from(secret.slice(6), 'base64'))
    .update(`msg_123.1739980800.${body}`).digest('base64');
  assert.equal(sig, expected);
});

await test('参数规范化 + canonical JSON', () => {
  const a = ev.normalizeArguments({ recipient: '  Me@Gear4AI.com ', subject_contains: 'HELLO', email_type: 'auth_code' });
  assert.deepEqual(a, { recipient: 'me@gear4ai.com', subject_contains: 'hello', email_type: 'auth_code' });
  assert.equal(
    ev.canonicalJson(ev.normalizeArguments({ from_contains: 'A@B.com', recipient: 'x@y.com' })),
    ev.canonicalJson(ev.normalizeArguments({ recipient: 'x@y.com', from_contains: 'a@b.com' })),
  );
  assert.throws(() => ev.normalizeArguments({ bogus: 'x' }), (e) => e.code === -32602);
  assert.throws(() => ev.normalizeArguments({ email_type: 'nope' }), (e) => e.code === -32602);
  assert.throws(() => ev.normalizeArguments({ recipient: 42 }), (e) => e.code === -32602);
  // include_subject：默认关，false 等同未设置，true 才保留，非布尔报错
  assert.deepEqual(ev.normalizeArguments({ include_subject: false }), {});
  assert.deepEqual(ev.normalizeArguments({ include_subject: true }), { include_subject: true });
  assert.throws(() => ev.normalizeArguments({ include_subject: 'yes' }), (e) => e.code === -32602);
  const email = { id: 1, messageId: null, fromAddress: 'a@b.com', fromName: null, toAddress: 'me@gear4ai.com', recipient: null, title: 'Secret 123', receivedAt: null, emailType: null };
  assert.equal('subject' in ev.buildOccurrence(email, 1, NOW).data, false);
  assert.equal(ev.buildOccurrence(email, 1, NOW, true).data.subject, 'Secret 123');
});

// ---------- Poll ----------

await test('poll：null cursor 起点、过滤、hasMore、truncated', async () => {
  const { env, db } = makeEnv();
  const id1 = insertEmail(db, { title: 'Code 123', email_type: 'auth_code', received_at: iso(NOW - 60_000) });
  const id2 = insertEmail(db, { from_address: 'bob@example.com', title: 'News', received_at: iso(NOW - 30_000) });
  insertEmail(db, { spoof_suspect: 1, title: 'spoof' });
  insertEmail(db, { direction: 'outbound', title: 'out' });
  const id5 = insertEmail(db, { title: 'Later', received_at: iso(NOW) });

  const start = await ev.pollEvents(env, { name: 'email.received', cursor: null }, { now: NOW });
  assert.deepEqual(start.events, []);
  assert.equal(ev.decodeCursor(start.cursor), id5);
  assert.equal(start.nextPollMs, 30000);
  assert.equal(start.resultType, 'complete');

  const page1 = await ev.pollEvents(env,
    { name: 'email.received', cursor: ev.encodeCursor(0), maxEvents: 2 }, { now: NOW });
  assert.equal(page1.events.length, 2);
  assert.equal(page1.hasMore, true);
  assert.equal(page1.events[0].data.email_id, id1);
  assert.equal(page1.events[0].eventId, `evt_email_${id1}`);
  assert.ok(!('cursor' in page1.events[0]));
  assert.ok(!JSON.stringify(page1).includes('body')); // 不带正文

  const page2 = await ev.pollEvents(env,
    { name: 'email.received', cursor: page1.cursor, maxEvents: 2 }, { now: NOW });
  assert.deepEqual(page2.events.map((e) => e.data.email_id), [id5]); // spoof/outbound 被滤掉
  assert.equal(page2.hasMore, false);

  const filtered = await ev.pollEvents(env, {
    name: 'email.received', cursor: ev.encodeCursor(0),
    arguments: { email_type: 'auth_code' },
  }, { now: NOW });
  assert.deepEqual(filtered.events.map((e) => e.data.email_id), [id1]);

  const byFrom = await ev.pollEvents(env, {
    name: 'email.received', cursor: ev.encodeCursor(0),
    arguments: { from_contains: 'BOB@', recipient: 'me@gear4ai.com' },
  }, { now: NOW });
  assert.deepEqual(byFrom.events.map((e) => e.data.email_id), [id2]);

  const aged = await ev.pollEvents(env, {
    name: 'email.received', cursor: ev.encodeCursor(0), maxAgeMs: 45_000,
  }, { now: NOW });
  assert.equal(aged.truncated, true); // id1 超龄被跳过
  assert.deepEqual(aged.events.map((e) => e.data.email_id), [id2, id5]);

  await rejectsCode(() => ev.pollEvents(env, { name: 'nope', cursor: null }), -32023,
    (e) => assert.equal(e.data.kind, 'event'));
});

// ---------- Subscribe / 投递 ----------

function echoFetch(calls, handler) {
  return async (url, init) => {
    calls.push({ url, init });
    const body = JSON.parse(init.body);
    if (body.type === 'verification') {
      return new Response(JSON.stringify({ challenge: body.challenge }), { status: 200 });
    }
    return handler ? handler(url, init, body) : new Response('ok', { status: 200 });
  };
}

await test('subscribe 验证握手成功 + dispatch 投递 + 签名头', async () => {
  const { env, db } = makeEnv();
  const calls = [];
  const secret = testSecret();
  const res = await ev.subscribeWebhook(env, 7, {
    name: 'email.received', arguments: { recipient: 'me@gear4ai.com' },
    delivery: { mode: 'webhook', url: 'https://hooks.example.com/alle', secret },
    cursor: null, ttlMs: null,
  }, { fetchFn: echoFetch(calls), now: NOW });
  assert.match(res.id, /^sub_[0-9a-f]{32}$/);
  assert.equal(res.refreshBefore, null);
  assert.equal(calls.length, 1); // verification
  assert.equal(calls[0].init.headers['X-MCP-Subscription-Id'], res.id);
  assert.equal(calls[0].init.redirect, 'manual');

  const id = insertEmail(db, { title: '验证码来了', email_type: 'auth_code' });
  await ev.dispatchEmailEvent(env, {
    id, messageId: '<m@x>', fromAddress: 'alice@example.com', fromName: 'Alice',
    toAddress: 'me@gear4ai.com', recipient: '[]', title: '验证码来了',
    receivedAt: iso(NOW), emailType: 'auth_code', direction: 'inbound', spoofSuspect: 0,
  }, { fetchFn: echoFetch(calls), now: NOW });
  assert.equal(calls.length, 2);
  const delivery = calls[1];
  const payload = JSON.parse(delivery.init.body);
  assert.equal(payload.name, 'email.received');
  assert.equal(payload.data.email_id, id);
  assert.equal(ev.decodeCursor(payload.cursor), id);
  // 标准验签
  const wid = delivery.init.headers['webhook-id'];
  const ts = delivery.init.headers['webhook-timestamp'];
  const expected = 'v1,' + createHmac('sha256', Buffer.from(secret.slice(6), 'base64'))
    .update(`${wid}.${ts}.${delivery.init.body}`).digest('base64');
  assert.equal(delivery.init.headers['webhook-signature'], expected);
  const row = db.prepare('SELECT status FROM event_deliveries').get();
  assert.equal(row.status, 'delivered');

  // spoof / 不匹配过滤不投递
  await ev.dispatchEmailEvent(env, {
    id: id + 100, messageId: null, fromAddress: 'x@gear4ai.com', fromName: null,
    toAddress: 'me@gear4ai.com', recipient: null, title: 'spoof',
    receivedAt: iso(NOW), emailType: 'none', direction: 'inbound', spoofSuspect: 1,
  }, { fetchFn: echoFetch(calls), now: NOW });
  assert.equal(calls.length, 2);

  // 刷新：同 key 幂等、带 deliveryStatus、不再验证
  const refresh = await ev.subscribeWebhook(env, 7, {
    name: 'email.received', arguments: { recipient: 'ME@gear4ai.com' },
    delivery: { mode: 'webhook', url: 'https://hooks.example.com/alle', secret },
    cursor: res.cursor, ttlMs: 3600_000,
  }, { fetchFn: echoFetch(calls), now: NOW + 1000 });
  assert.equal(refresh.id, res.id);
  assert.equal(refresh.refreshBefore, iso(NOW + 1000 + 3600_000));
  assert.equal(refresh.deliveryStatus.active, true);
  assert.equal(refresh.deliveryStatus.lastError, null);
  assert.equal(calls.length, 2); // 无新 verification、无重复回放
});

await test('subscribe 验证失败：challenge 不回显 / 5xx / 不可达', async () => {
  const { env } = makeEnv();
  const base = {
    name: 'email.received', arguments: {},
    delivery: { mode: 'webhook', url: 'https://hooks.example.com/x', secret: testSecret() },
  };
  await rejectsCode(() => ev.subscribeWebhook(env, 1, base, {
    fetchFn: async () => new Response(JSON.stringify({ challenge: 'wrong' }), { status: 200 }), now: NOW,
  }), -32027, (e) => assert.equal(e.data.reason, 'challenge_failed'));
  await rejectsCode(() => ev.subscribeWebhook(env, 1, base, {
    fetchFn: async () => new Response('err', { status: 503 }), now: NOW,
  }), -32027, (e) => assert.equal(e.data.reason, 'http_5xx'));
  await rejectsCode(() => ev.subscribeWebhook(env, 1, base, {
    fetchFn: async () => { throw new Error('connect ECONNREFUSED'); }, now: NOW,
  }), -32027, (e) => assert.equal(e.data.reason, 'connection_refused'));
});

await test('cursor 回放 + 410 放弃 + 退避重试至 failed', async () => {
  const { env, db } = makeEnv();
  const calls = [];
  const id1 = insertEmail(db, { title: 'one' });
  const id2 = insertEmail(db, { title: 'two' });
  // 回放：端点对事件回 410
  const res = await ev.subscribeWebhook(env, 3, {
    name: 'email.received', arguments: {},
    delivery: { mode: 'webhook', url: 'https://hooks.example.com/r', secret: testSecret() },
    cursor: ev.encodeCursor(0),
  }, { fetchFn: echoFetch(calls, () => new Response('gone', { status: 410 })), now: NOW });
  assert.equal(res.truncated, false);
  const rows = db.prepare('SELECT email_id, status FROM event_deliveries ORDER BY email_id').all();
  assert.deepEqual(rows.map((r) => [r.email_id, r.status]), [[id1, 'abandoned'], [id2, 'abandoned']]);

  // 退避：新订阅端点持续 500
  const calls2 = [];
  const failFetch = echoFetch(calls2, () => new Response('err', { status: 500 }));
  const id3 = insertEmail(db, { title: 'three' });
  await ev.subscribeWebhook(env, 3, {
    name: 'email.received', arguments: { subject_contains: 'three' },
    delivery: { mode: 'webhook', url: 'https://hooks.example.com/r', secret: testSecret() },
    cursor: ev.encodeCursor(id2),
  }, { fetchFn: failFetch, now: NOW });
  let d = db.prepare('SELECT * FROM event_deliveries WHERE email_id = ?').get(id3);
  assert.equal(d.status, 'pending');
  assert.equal(d.attempts, 1);
  assert.equal(d.next_attempt_at, iso(NOW + 30_000)); // 第一档退避 30s
  assert.equal(d.last_error, 'http_5xx');

  // 未到期不重试；到期逐档退避，满 5 次 failed
  await ev.processDueDeliveries(env, { fetchFn: failFetch, now: NOW + 10_000 });
  d = db.prepare('SELECT * FROM event_deliveries WHERE email_id = ?').get(id3);
  assert.equal(d.attempts, 1);
  let t = NOW + 30_000;
  for (const backoff of [120_000, 300_000, 600_000]) {
    await ev.processDueDeliveries(env, { fetchFn: failFetch, now: t });
    d = db.prepare('SELECT * FROM event_deliveries WHERE email_id = ?').get(id3);
    assert.equal(d.status, 'pending');
    assert.equal(d.next_attempt_at, iso(t + backoff));
    t += backoff;
  }
  await ev.processDueDeliveries(env, { fetchFn: failFetch, now: t });
  d = db.prepare('SELECT * FROM event_deliveries WHERE email_id = ?').get(id3);
  assert.equal(d.status, 'failed');
  assert.equal(d.attempts, 5);
  const sub = db.prepare(`SELECT last_error, failed_since FROM event_subscriptions WHERE arguments_json LIKE '%three%'`).get();
  assert.equal(sub.last_error, 'http_5xx');
  assert.ok(sub.failed_since);
});

await test('unsubscribe + 未知订阅/事件 + 订阅上限', async () => {
  const { env, db } = makeEnv();
  const calls = [];
  const params = {
    name: 'email.received', arguments: {},
    delivery: { mode: 'webhook', url: 'https://hooks.example.com/u', secret: testSecret() },
  };
  await ev.subscribeWebhook(env, 9, params, { fetchFn: echoFetch(calls), now: NOW });
  const out = await ev.unsubscribeWebhook(env, 9, {
    name: 'email.received', arguments: {}, delivery: { url: 'https://hooks.example.com/u' },
  });
  assert.equal(out.resultType, 'complete');
  assert.equal(db.prepare('SELECT COUNT(*) c FROM event_subscriptions').get().c, 0);
  await rejectsCode(() => ev.unsubscribeWebhook(env, 9, {
    name: 'email.received', arguments: {}, delivery: { url: 'https://hooks.example.com/u' },
  }), -32023, (e) => assert.equal(e.data.kind, 'subscription'));
  await rejectsCode(() => ev.subscribeWebhook(env, 9, { ...params, name: 'nope' },
    { fetchFn: echoFetch(calls), now: NOW }), -32023, (e) => assert.equal(e.data.kind, 'event'));
  await rejectsCode(() => ev.subscribeWebhook(env, 9, {
    ...params, delivery: { mode: 'push', url: 'https://hooks.example.com/u', secret: testSecret() },
  }, { fetchFn: echoFetch(calls), now: NOW }), -32026,
    (e) => assert.deepEqual(e.data, { feature: 'deliveryMode', value: 'push' }));

  // 上限 20：同 url 不同 arguments（已验证 url 不再握手）
  for (let i = 0; i < 20; i++) {
    await ev.subscribeWebhook(env, 11, {
      name: 'email.received', arguments: { subject_contains: `s${i}` },
      delivery: { mode: 'webhook', url: 'https://hooks.example.com/cap', secret: testSecret() },
    }, { fetchFn: echoFetch(calls), now: NOW });
  }
  await rejectsCode(() => ev.subscribeWebhook(env, 11, {
    name: 'email.received', arguments: { subject_contains: 'overflow' },
    delivery: { mode: 'webhook', url: 'https://hooks.example.com/cap', secret: testSecret() },
  }, { fetchFn: echoFetch(calls), now: NOW }), -32025,
    (e) => assert.deepEqual(e.data, { limit: 'subscriptions', max: 20 }));
});

await test('secret 轮换双签 + 表不存在时 dispatch/processDue 不抛', async () => {
  const { env, db } = makeEnv();
  const calls = [];
  const secret1 = testSecret();
  const secret2 = testSecret();
  const mk = (secret) => ({
    name: 'email.received', arguments: {},
    delivery: { mode: 'webhook', url: 'https://hooks.example.com/rot', secret },
  });
  await ev.subscribeWebhook(env, 5, mk(secret1), { fetchFn: echoFetch(calls), now: NOW });
  await ev.subscribeWebhook(env, 5, mk(secret2), { fetchFn: echoFetch(calls), now: NOW + 1000 });
  const id = insertEmail(db, {});
  await ev.dispatchEmailEvent(env, {
    id, messageId: null, fromAddress: 'a@b.com', fromName: null, toAddress: 'me@gear4ai.com',
    recipient: null, title: 't', receivedAt: iso(NOW), emailType: 'none',
    direction: 'inbound', spoofSuspect: 0,
  }, { fetchFn: echoFetch(calls), now: NOW + 2000 });
  const sigHeader = calls[calls.length - 1].init.headers['webhook-signature'];
  assert.equal(sigHeader.split(' ').length, 2); // 双签

  // 无新表的 env：入口容错
  const bare = new DatabaseSync(':memory:');
  bare.exec('CREATE TABLE email (id INTEGER PRIMARY KEY)');
  const bareEnv = { DB: { prepare: (sql) => { const s = bare.prepare(sql); let a = []; const self = {
    bind(...x) { a = x; return self; },
    async all() { return { results: s.all(...a) }; },
    async first() { return s.get(...a) ?? null; },
    async run() { return { meta: { changes: 0 } }; },
  }; return self; } } };
  await ev.dispatchEmailEvent(bareEnv, {
    id: 1, messageId: null, fromAddress: 'a@b.com', fromName: null, toAddress: 'me@gear4ai.com',
    recipient: null, title: 't', receivedAt: iso(NOW), emailType: 'none',
    direction: 'inbound', spoofSuspect: 0,
  }, { now: NOW });
  await ev.processDueDeliveries(bareEnv, { now: NOW });
});

console.log(`\n${passed} tests passed`);
