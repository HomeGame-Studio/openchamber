import { setChannelRepository, boundPublishInput, recoveredRepository } from '../lib/channel-repository.mjs';
import { createClerkClient } from '@clerk/backend';
import { requireAuth } from '../lib/auth.mjs';
import { acquireCollaborationStore, requireCollaborationStorage, CollaborationError, digest, secret } from '../lib/collaboration-store.mjs';
import { openChannelRuntime } from '../lib/channel-runtime.mjs';
import { validateRepoBinding } from '../lib/repo-binding.mjs';
import { publishGithub } from '../lib/github-publish.mjs';
import { repoCloneAuth } from '../lib/github-app.mjs';

const portalOrigin = () => process.env.TEAMFORGE_PUBLIC_ORIGIN || 'https://teamforge-tawny-two.vercel.app';
async function actorFor(userId) {
  const clerk = createClerkClient({ secretKey: process.env.CLERK_SECRET_KEY });
  const user = await clerk.users.getUser(userId);
  if (user.banned || user.locked) throw new CollaborationError('This account cannot access the workspace. Contact its administrator.', 403);
  const primary = user.primaryEmailAddress;
  if (primary?.verification?.status !== 'verified') throw new CollaborationError('Verify your email before joining this workspace.', 403);
  const email = primary.emailAddress.toLowerCase();
  const owner = userId === process.env.TEAMFORGE_OWNER_USER_ID || email === process.env.TEAMFORGE_OWNER_EMAIL?.trim().toLowerCase();
  return { id: userId, email, name: user.fullName || user.firstName || primary.emailAddress, owner };
}
export default async function handler(req, res) {
  res.setHeader('cache-control', 'no-store');
  if (!['GET', 'POST', 'DELETE'].includes(req.method)) return res.status(405).json({ error: 'Method not allowed.' });
  let operation;
  try {
    requireCollaborationStorage();
    // Hold admission for the complete request, including a long-running launch.
    // Its writes must finish before migration snapshots the source database.
    operation = await acquireCollaborationStore();
    const store = operation.store;
    const query = new URL(req.url, 'https://localhost').searchParams;
    const body = req.body || {};
    const action = req.method === 'GET' ? query.get('action') || 'bootstrap' : body.action;
    const id = req.method === 'GET' ? query.get('channel') : body.channel;
    if (['exchange', 'authorize', 'workspace', 'github-publish', 'runtime-skills'].includes(action)) {
      if (req.method !== 'POST') throw new CollaborationError('Method not allowed.', 405);
      const record = await store.read(`runtime:${id}`);
      const credential = String(req.headers.authorization || '').replace(/^Bearer /, '');
      if (!record || digest(credential) !== record.secretHash) throw new CollaborationError('Unauthorized runtime.', 401);
      if (record.repositorySwitch) throw new CollaborationError('Repository settings are being applied. Reopen the channel to continue.', 503);
      if (action === 'github-publish') {
        const channel = await store.channel({ owner: true }, id);
        const owner = await actorFor(channel.githubUserId);
        if (!owner.owner) throw new CollaborationError('The channel owner must reconnect GitHub.', 403);
        await store.channel(owner, id);
        const lock = await store.lock(id);
        if (!lock) throw new CollaborationError('Another channel operation is running. Retry shortly.', 409);
        try {
          const latest = await store.read(`runtime:${id}`);
          if (latest?.repositorySwitch) throw new CollaborationError('Repository settings are being applied.', 409);
          const binding = await store.channel(owner, id);
          return res.status(200).json(await publishGithub(binding, boundPublishInput(binding, body.input)));
        }
        finally { await store.unlock(id, lock); }
      }
      if (action === 'exchange') {
        const identity = await store.consume(id, body.token);
        const actor = await actorFor(identity.id);
        await store.channel(actor, id);
        const token = secret();
        await store.write(`session:${digest(token)}`, { actor, channel: id }, 'EX', 28800);
        return res.status(200).json({ token });
      }
      const session = await store.read(`session:${digest(body.token || '')}`);
      if (!session || session.channel !== id) throw new CollaborationError('Session expired.', 401);
      const actor = session.actor;
      const channel = await store.channel(actor, id);
      if (action === 'runtime-skills') return res.status(200).json({ skills: await store.skills(actor, id) });
      if (action === 'workspace') return res.status(200).json({ channel: { ...channel, directory: record.directory || '/vercel/sandbox' }, channels: await store.list(actor), actor: { name: actor.name, owner: actor.owner } });
      return res.status(200).json({ ok: true, author: actor.name, subject: actor.id });
    }
    const auth = await requireAuth(req);
    if (!auth.ok || auth.preview) throw new CollaborationError(auth.error || 'Sign in to Teamforge.', auth.status || 401);
    if (req.method !== 'GET' && req.headers.origin !== portalOrigin()) throw new CollaborationError('Open Teamforge from its workspace address and retry.', 403);
    const actor = await actorFor(auth.userId);
    if (action === 'skills' && req.method === 'GET') return res.status(200).json({ skills: await store.skills(actor, id) });
    if (action === 'save-skill' && req.method === 'POST') return res.status(200).json({ skill: await store.saveSkill(actor, id, body.skill || {}) });
    if (action === 'delete-skill' && req.method === 'POST') { await store.deleteSkill(actor, id, body); return res.status(200).json({ ok: true }); }
    if (action === 'share-skill' && req.method === 'POST') return res.status(200).json({ skill: await store.shareSkill(actor, id, body) });
    if (action === 'bootstrap') return res.status(200).json({ actor, channels: await store.list(actor) });
    if (action === 'create' && req.method === 'POST') {
      if (!actor.owner) throw new CollaborationError('Only the owner can create channels.', 403);
      let repo = '';
      if (body.repo) {
        try { repo = validateRepoBinding(body).repo; }
        catch (error) { throw new CollaborationError(error.message); }
        await repoCloneAuth(repo, actor.id);
      }
      const channel = await store.create(actor, { ...body, repo });
      return res.status(201).json({ channel });
    }
    if (action === 'repository' && req.method === 'POST') {
      if (!actor.owner) throw new CollaborationError('Only the owner can change repositories.', 403);
      const current = await store.channel(actor, id);
      const runtime = await store.read(`runtime:${id}`);
      if (runtime?.name) {
        await openChannelRuntime(store, current, portalOrigin(), { trustApprovals: body.trustApprovals });
        if (runtime.repositorySwitch) {
          const recovered = await store.channel(actor, id);
          return res.status(200).json({ channel: recoveredRepository(recovered, body) });
        }
      }
      return res.status(200).json({ channel: await setChannelRepository(store, actor, id, body) });
    }
    if (action === 'accept' && req.method === 'POST') return res.status(200).json({ channel: await store.accept(actor, body.token) });
    if (action === 'messages' && req.method === 'GET') return res.status(200).json({ messages: await store.messages(actor, id) });
    if (action === 'members' && req.method === 'GET') return res.status(200).json({ members: await store.members(actor, id) });
    if (action === 'post' && req.method === 'POST') return res.status(201).json({ message: await store.post(actor, id, body) });
    if (action === 'revoke' && req.method === 'POST') { await store.revoke(actor, id, body.member); return res.status(200).json({ ok: true }); }
    if (action === 'invite' && req.method === 'POST') {
      const token = await store.invite(actor, id, body.email);
      const url = `${portalOrigin()}/collaborate.html?invite=${encodeURIComponent(token)}`;
      const clerk = createClerkClient({ secretKey: process.env.CLERK_SECRET_KEY });
      const existing = await clerk.users.getUserList({ emailAddress: [body.email.toLowerCase()], limit: 1 });
      if (!existing.data.length) {
        try { await clerk.invitations.createInvitation({ emailAddress: body.email.toLowerCase(), redirectUrl: url, ignoreExisting: true }); }
        catch { throw new CollaborationError('Could not send the sign-up invitation. Check the email address and retry.', 502); }
      }
      return res.status(201).json({ url, emailSent: !existing.data.length });
    }
    if (action === 'launch' && req.method === 'POST') {
      const channel = await store.channel(actor, id);
      const runtime = await openChannelRuntime(store, channel, portalOrigin());
      return res.status(200).json({ action: `${runtime.origin}/__teamforge/launch`, ticket: await store.ticket(actor, id), origin: runtime.origin });
    }
    throw new CollaborationError('Unknown workspace action.', 404);
  } catch (error) {
    // SDK exception messages may contain request credentials, including tokens
    // loaded from encrypted storage rather than process.env.
    console.error('Collaboration request failed', { action: req.body?.action, status: error.status || 502 });
    const status = error.status || (error.code?.startsWith('github_') ? 409 : 502);
    // Provider errors can include request details. Keep unexpected errors server-side.
    const body = { error: error instanceof CollaborationError || error.code?.startsWith('github_') ? error.message : 'The workspace service could not finish this request. Please retry.' };
    if (error.code?.startsWith('github_')) body.code = error.code;
    if (error.code === 'repository_trust_required') { body.code = error.code; body.fingerprint = error.fingerprint; body.directory = error.directory; }
    if (error.code?.startsWith('github_publish_') && /^teamforge\/[a-zA-Z0-9][a-zA-Z0-9._-]{0,99}$/.test(error.branch || '') && /^[a-f0-9]{40}$/.test(error.commit || '')) {
      body.branch = error.branch;
      body.commit = error.commit;
    }
    return res.status(status).json(body);
  } finally {
    try { await operation?.release(); }
    catch { console.error('Collaboration operation lease cleanup failed.'); }
  }
}
