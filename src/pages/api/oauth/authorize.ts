// OAuth 授权端点：单用户系统，同意页需输入 Alle 账号密码（限流同登录）。
// 授权范围锁死在测试收件地址，页面明示。
import { timingSafeEqual } from 'crypto';
import {
  FULL_SCOPE,
  OAuthError,
  TEST_RECIPIENT,
  issueCode,
  redirectWithParams,
  validateAuthorizeParams,
  type AuthorizeParams,
} from '@/lib/mcp/oauth';
import { oauthEnv, originOf } from './metadata';

import type { NextApiRequest, NextApiResponse } from 'next';

function esc(s: string): string {
  return s.replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);
}

function renderPage(
  p: AuthorizeParams,
  q: Record<string, string | undefined>,
  error?: string,
): string {
  const hidden = [
    'client_id',
    'redirect_uri',
    'response_type',
    'code_challenge',
    'code_challenge_method',
    'scope',
    'state',
    'resource',
  ]
    .filter((k) => q[k])
    .map((k) => `<input type="hidden" name="${k}" value="${esc(q[k] as string)}">`)
    .join('\n');
  const redirectHost = new URL(p.redirectUri).host;
  return `<!doctype html>
<html lang="zh-CN"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>Alle 授权</title>
<style>
body{font-family:system-ui,sans-serif;margin:0;display:grid;place-items:center;min-height:100vh;background:#f6f6f4;color:#1c1c1a}
.card{background:#fff;border:1px solid #e3e3de;border-radius:16px;padding:28px;max-width:420px;width:calc(100% - 48px)}
h1{font-size:19px;margin:0 0 12px}p{font-size:14px;line-height:1.6;color:#444}
.scope{background:#f0f6ef;border:1px solid #cfe3cc;border-radius:10px;padding:12px 14px;font-size:14px}
label{display:block;font-size:13px;margin:14px 0 6px;color:#555}
input[type=text],input[type=password]{width:100%;box-sizing:border-box;padding:10px 12px;border:1px solid #ccc;border-radius:8px;font-size:15px}
.row{display:flex;gap:10px;margin-top:20px}
button{flex:1;padding:11px;border-radius:9px;border:1px solid #ccc;background:#fff;font-size:15px;cursor:pointer}
button.approve{background:#1c6b34;border-color:#1c6b34;color:#fff}
.err{background:#fdecec;border:1px solid #f3c2c2;border-radius:10px;padding:10px 12px;font-size:14px;color:#8a1f1f}
.meta{font-size:12px;color:#888;word-break:break-all}
</style></head><body>
<form class="card" method="POST" action="/api/oauth/authorize">
<h1>授权 MCP 客户端访问 Alle</h1>
<p><strong>${esc(p.clientName || '未命名客户端')}</strong> 请求连接你的 Alle 邮箱（回调域名 ${esc(redirectHost)}）。</p>
${p.scope === FULL_SCOPE
    ? `<div class="scope" style="background:#fdf3e7;border-color:#ecc9a3">授权范围（正式）：<strong>完整邮箱 MCP 访问</strong>——读取全部邮件、发信、删除、事件订阅均可，服务端不做限制。只在你信任这个客户端时批准。</div>`
    : `<div class="scope">授权范围（锁死）：仅 <strong>${esc(TEST_RECIPIENT)}</strong> 的新邮件事件订阅与该地址邮件读取。不能读取其他邮件、不能发信、不能删除。</div>`}
${error ? `<p class="err">${esc(error)}</p>` : ''}
<label>Alle 用户名</label>
<input type="text" name="username" autocomplete="username" required>
<label>Alle 密码</label>
<input type="password" name="password" autocomplete="current-password" required>
${hidden}
<div class="row">
<button type="submit" name="decision" value="deny">拒绝</button>
<button type="submit" name="decision" value="approve" class="approve">批准授权</button>
</div>
<p class="meta">client_id: ${esc(p.clientId)}</p>
</form></body></html>`;
}

function constantTimeEqual(a: string, b: string): boolean {
  const ba = Buffer.from(a);
  const bb = Buffer.from(b);
  if (ba.length !== bb.length) return false;
  return timingSafeEqual(ba, bb);
}

async function checkRateLimit(db: CloudflareEnv['DB'], ip: string): Promise<boolean> {
  const now = Math.floor(Date.now() / 1000);
  await db.prepare('DELETE FROM login_attempts WHERE attempted_at < ?').bind(now - 3600).run();
  const globalRow = (await db
    .prepare('SELECT COUNT(*) AS n FROM login_attempts WHERE attempted_at >= ?')
    .bind(now - 60)
    .first()) as { n: number } | null;
  if ((globalRow?.n ?? 0) >= 20) return false;
  const ipRow = (await db
    .prepare('SELECT COUNT(*) AS n FROM login_attempts WHERE ip = ? AND attempted_at >= ?')
    .bind(ip, now - 60)
    .first()) as { n: number } | null;
  return (ipRow?.n ?? 0) < 5;
}

export default async function handler(req: NextApiRequest, res: NextApiResponse) {
  const env = await oauthEnv();
  const origin = originOf(req);
  const raw: Record<string, string | undefined> =
    req.method === 'POST'
      ? typeof req.body === 'string'
        ? Object.fromEntries(new URLSearchParams(req.body))
        : (req.body as Record<string, string | undefined>) || {}
      : Object.fromEntries(
          Object.entries(req.query).map(([k, v]) => [k, Array.isArray(v) ? v[0] : v]),
        );

  let params: AuthorizeParams;
  try {
    params = await validateAuthorizeParams(env, raw);
  } catch (e) {
    const msg = e instanceof OAuthError ? e.message : '授权请求无效';
    res.setHeader('Content-Type', 'text/html; charset=utf-8');
    return res
      .status(400)
      .send(`<!doctype html><html lang="zh-CN"><body style="font-family:system-ui;padding:40px"><h1>授权请求无效</h1><p>${esc(msg)}</p></body></html>`);
  }

  if (req.method === 'GET') {
    res.setHeader('Content-Type', 'text/html; charset=utf-8');
    res.setHeader('Cache-Control', 'no-store');
    return res.status(200).send(renderPage(params, raw));
  }
  if (req.method !== 'POST') return res.status(405).json({ error: 'method_not_allowed' });

  if (raw.decision !== 'approve') {
    return res.redirect(
      302,
      redirectWithParams(params.redirectUri, {
        error: 'access_denied',
        state: params.state,
        iss: origin,
      }),
    );
  }

  const ip =
    (typeof req.headers['cf-connecting-ip'] === 'string' && req.headers['cf-connecting-ip']) ||
    'unknown';
  const renderError = (msg: string, status = 401) => {
    res.setHeader('Content-Type', 'text/html; charset=utf-8');
    return res.status(status).send(renderPage(params, raw, msg));
  };
  if (!(await checkRateLimit(env.DB, ip))) return renderError('尝试太频繁，稍后再试', 429);

  const usernameOk = !!env.USERNAME && constantTimeEqual(raw.username || '', env.USERNAME);
  const passwordOk = !!env.PASSWORD && constantTimeEqual(raw.password || '', env.PASSWORD);
  if (!usernameOk || !passwordOk) {
    await env.DB.prepare('INSERT INTO login_attempts (ip, attempted_at) VALUES (?, ?)')
      .bind(ip, Math.floor(Date.now() / 1000))
      .run();
    return renderError('用户名或密码不正确');
  }

  const code = await issueCode(env, params, Math.floor(Date.now() / 1000));
  return res.redirect(
    302,
    redirectWithParams(params.redirectUri, { code, state: params.state, iss: origin }),
  );
}
