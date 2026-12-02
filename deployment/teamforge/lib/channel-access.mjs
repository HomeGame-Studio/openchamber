import { createClerkClient } from '@clerk/backend';
import { requireAuth } from './auth.mjs';

const defaultChannels = {
  'build-room': { name: 'build-room', visibility: 'team', description: 'Ship the first collaborative agent loop' },
  general: { name: 'general', visibility: 'team', description: 'Team updates and announcements' },
  'model-lab': { name: 'model-lab', visibility: 'private', description: 'Compare models, prompts, and routing' },
};

function configuredAccess() {
  try { return JSON.parse(process.env.TEAMFORGE_CHANNEL_ACCESS || '{}'); } catch { return {}; }
}

export function channelConfig() {
  return Object.values(defaultChannels).map(({ name, visibility, description }) => ({ name, visibility, description }));
}

export async function canAccessChannel(channel, auth) {
  if (auth.preview) return true;
  const rule = { 'model-lab': ['owner'], ...configuredAccess() }[channel];
  if (rule === '*' || rule === undefined) return true;
  if (!Array.isArray(rule)) return false;
  if (rule.includes(auth.userId)) return true;
  if (!rule.includes('owner')) return false;
  if (process.env.TEAMFORGE_OWNER_USER_ID && auth.userId === process.env.TEAMFORGE_OWNER_USER_ID) return true;
  const ownerEmail = process.env.TEAMFORGE_OWNER_EMAIL?.trim().toLowerCase();
  if (!ownerEmail) return false;
  try {
    const clerk = createClerkClient({ secretKey: process.env.CLERK_SECRET_KEY });
    const user = await clerk.users.getUser(auth.userId);
    const email = user.primaryEmailAddress;
    return email?.emailAddress.toLowerCase() === ownerEmail && email.verification?.status === 'verified';
  } catch {
    return false;
  }
}

export async function isWorkspaceOwner(auth) {
  if (!auth?.ok) return false;
  if (auth.preview) return true;
  if (process.env.TEAMFORGE_OWNER_USER_ID && auth.userId === process.env.TEAMFORGE_OWNER_USER_ID) return true;
  const ownerEmail = process.env.TEAMFORGE_OWNER_EMAIL?.trim().toLowerCase();
  if (!ownerEmail) return false;
  try {
    const clerk = createClerkClient({ secretKey: process.env.CLERK_SECRET_KEY });
    const user = await clerk.users.getUser(auth.userId);
    const email = user.primaryEmailAddress;
    return email?.emailAddress.toLowerCase() === ownerEmail && email.verification?.status === 'verified';
  } catch { return false; }
}

export async function authorizeChannel(req, channel) {
  const auth = await requireAuth(req);
  if (!auth.ok) return auth;
  if (!defaultChannels[channel]) return { ok: false, status: 404, error: 'Channel not found.' };
  if (!(await canAccessChannel(channel, auth))) return { ok: false, status: 403, error: 'You are not a member of this channel.' };
  return auth;
}
