import { authorizeChannel } from '../lib/channel-access.mjs';
import { listMessages } from '../lib/store.mjs';

export default async function handler(req, res) {
  const channel = new URL(req.url, 'http://localhost').searchParams.get('channel') || '';
  if (req.method !== 'GET') return res.status(405).json({ error: 'Method not allowed' });
  const auth = await authorizeChannel(req, channel);
  if (!auth.ok) return res.status(auth.status).json({ error: auth.error });
  return res.status(200).json({ messages: await listMessages(channel) });
}
