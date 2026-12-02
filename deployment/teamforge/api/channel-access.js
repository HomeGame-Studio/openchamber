import { authorizeChannel } from '../lib/channel-access.mjs';

export default async function handler(req, res) {
  const channel = new URL(req.url, 'http://localhost').searchParams.get('channel') || '';
  const auth = await authorizeChannel(req, channel);
  return res.status(auth.ok ? 200 : auth.status).json(auth.ok ? { ok: true } : { error: auth.error });
}
