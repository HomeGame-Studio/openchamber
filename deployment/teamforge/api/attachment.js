import { authorizeChannel } from '../lib/channel-access.mjs';
import { attachmentSummary, getAttachment, saveAttachment, validateUpload } from '../lib/attachments.mjs';

export default async function handler(req, res) {
  if (!['GET', 'POST'].includes(req.method)) return res.status(405).json({ error: 'Method not allowed' });
  const query = new URL(req.url, 'http://localhost').searchParams;
  const channel = req.method === 'POST' ? req.body?.channel : query.get('channel');
  const auth = await authorizeChannel(req, channel || '');
  if (!auth.ok) return res.status(auth.status).json({ error: auth.error });
  try {
    if (req.method === 'POST') {
      const file = validateUpload(req.body);
      return res.status(201).json({ file: await saveAttachment(channel, auth.userId, file) });
    }
    const file = await getAttachment(query.get('id'), channel);
    if (!file) return res.status(404).json({ error: 'File not found in this channel.' });
    return res.status(200).json({ file: { ...attachmentSummary(file), base64: file.base64 } });
  } catch (error) {
    return res.status(400).json({ error: error instanceof Error ? error.message : 'Could not access attachment.' });
  }
}
