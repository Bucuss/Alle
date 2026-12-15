// OAuth 动态客户端注册（RFC 7591，public client + PKCE）
import { OAuthError, registerClient } from '@/lib/mcp/oauth';
import { oauthEnv } from './metadata';

import type { NextApiRequest, NextApiResponse } from 'next';

export default async function handler(req: NextApiRequest, res: NextApiResponse) {
  if (req.method !== 'POST') return res.status(405).json({ error: 'method_not_allowed' });
  try {
    const env = await oauthEnv();
    const body = typeof req.body === 'string' ? JSON.parse(req.body) : req.body || {};
    const client = await registerClient(env, body, Math.floor(Date.now() / 1000));
    return res.status(201).json(client);
  } catch (e) {
    if (e instanceof OAuthError) {
      return res.status(e.status).json({ error: e.error, error_description: e.message });
    }
    return res.status(500).json({ error: 'server_error', error_description: '内部错误' });
  }
}
