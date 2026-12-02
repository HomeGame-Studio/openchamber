import { createHash, randomBytes } from 'node:crypto';

export const digest = value => createHash('sha256').update(String(value)).digest('hex');
export const secret = () => randomBytes(32).toString('base64url');
export class CollaborationError extends Error {
  constructor(message, status = 400) { super(message); this.status = status; }
}
export function validateChannel(input) {
  const name = String(input.name || '').trim();
  if (!/^[a-z0-9][a-z0-9-]{0,59}$/.test(name)) throw new CollaborationError('Use up to 60 lowercase letters, numbers, and hyphens.');
  const context = String(input.context || '').trim();
  if (context.length > 16000) throw new CollaborationError('Channel context is limited to 16,000 characters.');
  return { name, context };
}

