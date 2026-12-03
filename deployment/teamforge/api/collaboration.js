import { cachedRuntimeActor } from '../lib/runtime-identity.mjs';
import { channelChats } from '../lib/channel-chats.mjs';
import { setChannelRepository, boundPublishInput } from '../lib/channel-repository.mjs';
import { requirePrivateChannel } from '../lib/channel-onboarding.mjs';
import { actorFor, assertRoleTarget } from '../lib/collaboration-actor.mjs';
import { requireAuth } from '../lib/auth.mjs';
import { acquireCollaborationStore, requireCollaborationStorage, CollaborationError, digest, secret } from '../lib/collaboration-store.mjs';
import { openChannelRuntime } from '../lib/channel-runtime.mjs';
import { validateRepoBinding } from '../lib/repo-binding.mjs';
import { publishGithub } from '../lib/github-publish.mjs';
import { repoCloneAuth } from '../lib/github-app.mjs';

const portalOrigin = () => process.env.TEAMFORGE_PUBLIC_ORIGIN || 'https://teamforge-tawny-two.vercel.app';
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
    if (['exchange', 'authorize', 'workspace', 'github-publish', 'runtime-skills', 'manage-chats'].includes(action)) {
      if (req.method !== 'POST') throw new CollaborationError('Method not allowed.', 405);
      const record = await store.read(`runtime:${id}`);
      const credential = String(req.headers.authorization || '').replace(/^Bearer /, '');
      if (!record || digest(credential) !== record.secretHash) throw new CollaborationError('Unauthorized runtime.', 401);
      if (record.repositorySwitch) throw new CollaborationError('Repository settings are being applied. Reopen the channel to continue.', 503);
      if (action === 'github-publish') {
        const channel = await store.channel({ owner: true }, id);
        const owner = await actorFor(channel.githubUserId);
        await store.requireAdmin(owner);
        await store.channel(owner, id);
        const lock = await store.lock(id);
        if (!lock) throw new CollaborationError('Another channel operation is running. Retry shortly.', 409);
        try {
          const latest = await store.read(`runtime:${id}`);
          if (latest?.repositorySwitch) throw new CollaborationError('Repository settings are being applied.', 409);
          const binding = await store.channel(owner, id);
          if (binding.githubUserId !== owner.id) throw new CollaborationError('The channel GitHub connection changed. Retry.', 409);
          await store.requireAdmin(owner);
          return res.status(200).json(await publishGithub(binding, boundPublishInput(binding, body.input)));
        }
        finally { await store.unlock(id, lock); }
      }
      if (['exchange', 'authorize', 'workspace', 'manage-chats'].includes(action) && body.protocol !== 2) throw new CollaborationError('Reopen this workspace from Back to channels to install the latest permissions.', 503);
      if (action === 'exchange') {
        const identity = await store.consume(id, body.token);
        const actor = await cachedRuntimeActor(identity);
        await store.channel(actor, id);
        const token = secret();
        await store.write(`session:${digest(token)}`, { actor, channel: id }, 'EX', 28800);
        return res.status(200).json({ token });
      }
      const session = await store.read(`session:${digest(body.token || '')}`);
      if (!session || session.channel !== id) throw new CollaborationError('Session expired.', 401);
      const actor = await cachedRuntimeActor(session.actor);
      const channel = await store.channel(actor, id);
      if (action === 'manage-chats') { await store.requireAdmin(actor); return res.status(200).json({ ok: true }); }
      if (action === 'runtime-skills') return res.status(200).json({ skills: await store.skills(actor, id) });
      if (action === 'workspace') return res.status(200).json({ channel: { ...channel, directory: record.directory || '/vercel/sandbox' }, channels: await store.list(actor), actor: { id: actor.id, name: actor.name, owner: actor.owner } });
      return res.status(200).json({ ok: true, author: actor.name, subject: actor.id });
    }
    const auth = await requireAuth(req);
    if (!auth.ok || auth.preview) throw new CollaborationError(auth.error || 'Sign in to Teamforge.', auth.status || 401);
    if (req.method !== 'GET' && req.headers.origin !== portalOrigin()) throw new CollaborationError('Open Teamforge from its workspace address and retry.', 403);
    const actor = { ...await actorFor(auth.userId), sessionId: auth.sessionId, firstFactorAge: auth.factorVerificationAge?.[0] };
    if (action === 'skills' && req.method === 'GET') return res.status(200).json({ skills: await store.skills(actor, id) });
    if (action === 'save-skill' && req.method === 'POST') return res.status(200).json({ skill: await store.saveSkill(actor, id, body.skill || {}) });
    if (action === 'delete-skill' && req.method === 'POST') { await store.deleteSkill(actor, id, body); return res.status(200).json({ ok: true }); }
    if (action === 'share-skill' && req.method === 'POST') return res.status(200).json({ skill: await store.shareSkill(actor, id, body) });
    if (['bootstrap', 'invite', 'pending-grants', 'begin-grant', 'accept-grant'].includes(action) && !store.ensureWelcome) {
      throw new CollaborationError('Channel onboarding requires PostgreSQL storage. Contact your workspace administrator.', 503);
    }
    if (action === 'bootstrap' && req.method === 'GET') {
      await store.ensureWelcome(actor);
      return res.status(200).json({ actor: { ...actor, admin: ['owner', 'admin'].includes(await store.role(actor)) },
        channels: await store.list(actor), removedChannels: await store.list(actor, { removed: true }), pendingGrants: await store.pendingGrants(actor) });
    }
    if (action === 'pending-grants' && req.method === 'GET') return res.status(200).json({ grants: await store.pendingGrants(actor) });
    if (action === 'begin-grant' && req.method === 'POST') return res.status(200).json(await store.beginGrant(actor, body.grant));
    if (action === 'accept-grant' && req.method === 'POST') return res.status(200).json({ channel: await store.acceptGrant(actor, body.grant, body.challenge) });
    if (action === 'remove-channel' && req.method === 'POST') return res.status(200).json({ channel: await store.removeChannel(actor, id, body.confirmation) });
    if (action === 'restore-channel' && req.method === 'POST') return res.status(200).json({ channel: await store.restoreChannel(actor, id) });
    if (action === 'chats' && req.method === 'GET') return res.status(200).json({ chats: await channelChats(store, actor, id), canDelete: ['owner', 'admin'].includes(await store.role(actor)) });
    if (action === 'delete-chat' && req.method === 'POST') { await channelChats(store, actor, id, body); return res.status(200).json({ ok: true }); }
    if (action === 'create' && req.method === 'POST') {
      await store.requireAdmin(actor);
      let repo = '';
      if (body.repo) {
        try { repo = validateRepoBinding(body).repo; }
        catch (error) { throw new CollaborationError(error.message); }
        await repoCloneAuth(repo, actor.id, { personalOnly: !actor.owner });
      }
      const channel = await store.create(actor, { ...body, repo });
      return res.status(201).json({ channel });
    }
    if (action === 'repository' && req.method === 'POST') {
      await store.requireAdmin(actor);
      const current = await store.channel(actor, id);
      requirePrivateChannel(current);
      const runtime = await store.read(`runtime:${id}`);
      if (runtime?.name) {
        await openChannelRuntime(store, current, portalOrigin(), { trustApprovals: body.trustApprovals, deferRepositoryRecovery: true });
      }
      return res.status(200).json({ channel: await setChannelRepository(store, actor, id, body) });
    }
    if (action === 'accept' && req.method === 'POST') return res.status(200).json({ channel: await store.accept(actor, body.token) });
    if (action === 'messages' && req.method === 'GET') return res.status(200).json({ messages: await store.messages(actor, id) });
    if (action === 'members' && req.method === 'GET') return res.status(200).json({ members: await store.members(actor, id), canManage: ['owner', 'admin'].includes(await store.role(actor)) });
    if (action === 'set-role' && req.method === 'POST') {
      await store.requireAdmin(actor);
      await store.channel(actor, id);
      await assertRoleTarget(body.member);
      return res.status(200).json({ member: await store.setRole(actor, id, body.member, body.role) });
    }
    if (action === 'post' && req.method === 'POST') return res.status(201).json({ message: await store.post(actor, id, body) });
    if (action === 'revoke' && req.method === 'POST') { await store.revoke(actor, id, body.member); return res.status(200).json({ ok: true }); }
    if (action === 'invite' && req.method === 'POST') {
      return res.status(201).json({ grant: await store.createGrant(actor, id, body.email) });
    }
    if (action === 'launch' && req.method === 'POST') {
      const channel = await store.channel(actor, id);
      const runtime = await openChannelRuntime(store, channel, portalOrigin());
      const chat = body.sessionId;
      if (chat && !/^ses_[A-Za-z0-9]+$/.test(chat)) throw new CollaborationError('Choose a valid chat.');
      return res.status(200).json({ action: `${runtime.origin}/__teamforge/launch${chat ? '?chat=' + encodeURIComponent(chat) : ''}`,  ticket: await store.ticket(actor, id), origin: runtime.origin });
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
