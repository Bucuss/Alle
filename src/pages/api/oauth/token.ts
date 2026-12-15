// OAuth token 端点：authorization_code（PKCE）+ refresh_token（轮换）
import { OAuthError, exchangeCode, refreshTokens } from '@/lib/mcp/oauth';
import { oauthEnv } from './metadata';

import type { NextApiRequest, NextApiResponse } from 'next';

export default async function handler(req: NextApiRequest, res: NextApiResponse) {
  if (req.method !== 'POST') return res.status(405).json({ error: 'method_not_allowed' });
  res.setHeader('Cache-Control', 'no-store');
  try {
    const env = await oauthEnv();
    const form: Record<string, string | undefined> =
      typeof req.body === 'string'
        ? Object.fromEntries(new URLSearchParams(req.body))
        : (req.body as Record<string, string | undefined>) || {};
    const nowS = Math.floor(Date.now() / 1000);
    if (form.grant_type === 'authorization_code') {
      return res.status(200).json(await exchangeCode(env, form, nowS));
    }
    if (form.grant_type === 'refresh_token') {
      return res.status(200).json(await refreshTokens(env, form, nowS));
    }
    return res
      .status(400)
      .json({ error: 'unsupported_grant_type', error_description: '只支持 authorization_code / refresh_token' });
  } catch (e) {
    if (e instanceof OAuthError) {
      return res.status(e.status).json({ error: e.error, error_description: e.message });
    }
    return res.status(500).json({ error: 'server_error', error_description: '内部错误' });
  }
}
