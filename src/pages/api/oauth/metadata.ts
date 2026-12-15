// OAuth discovery metadata（经 next.config rewrites 挂到 /.well-known/*）
import { getCloudflareContext } from '@opennextjs/cloudflare';
import {
  authorizationServerMetadata,
  protectedResourceMetadata,
} from '@/lib/mcp/oauth';

import type { NextApiRequest, NextApiResponse } from 'next';

export function originOf(req: NextApiRequest): string {
  const host = req.headers.host || 'alle.zzm773.workers.dev';
  return `https://${host}`;
}

export async function oauthEnv() {
  const { env } = await getCloudflareContext();
  return env as CloudflareEnv;
}

export default async function handler(req: NextApiRequest, res: NextApiResponse) {
  if (req.method !== 'GET') return res.status(405).json({ error: 'method_not_allowed' });
  const kind = String(req.query.kind || '');
  const origin = originOf(req);
  res.setHeader('Cache-Control', 'public, max-age=300');
  if (kind === 'protected-resource') return res.status(200).json(protectedResourceMetadata(origin));
  if (kind === 'authorization-server') return res.status(200).json(authorizationServerMetadata(origin));
  return res.status(404).json({ error: 'not_found' });
}
