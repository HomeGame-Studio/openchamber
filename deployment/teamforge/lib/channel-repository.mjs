import { actorFor } from './collaboration-actor.mjs';
import { randomUUID } from 'node:crypto';
import { Sandbox } from '@vercel/sandbox';
import { CollaborationError, validateChannel } from './collaboration-types.mjs';
import { validateRepoBinding } from './repo-binding.mjs';
import { repoCloneAuth } from './github-app.mjs';
import { prepareCheckout } from './repository-checkout.mjs';
import { repositorySession } from './repository-session.mjs';

export function recoveredRepository(channel, input) {
  let repo;
  try { repo = validateRepoBinding({ repo: input.repo }).repo; } catch (error) { throw new CollaborationError(error.message); }
  const { context } = validateChannel({ name: channel.name, context: input.context });
  if (channel.repo.toLowerCase() !== repo.toLowerCase() || channel.context !== context) {
    throw new CollaborationError('The previous switch finished. Reload repository settings before making another change.', 409);
  }
  return channel;
}

export function channelLease(store, id, token) {
  let lost = false;
  const renew = async () => { if (!await store.renew(id, token)) lost = true; };
  const timer = setInterval(() => { void renew().catch(() => { lost = true; }); }, 30000);
  timer.unref?.();
  return {
    async check() { await renew(); if (lost) throw new CollaborationError('The channel operation expired. Reopen the channel to recover.', 409); },
    close() { clearInterval(timer); },
  };
}

// An interrupted operation is resumed, never rolled back after an ambiguous commit.
// While the durable marker exists, portal authorization refuses new workspace work.
export async function finishRepositorySwitch(store, channel, record, sandbox, lease, native = repositorySession, trustApprovals = {}, resolveActor = actorFor) {
  const pending = record.repositorySwitch;
  if (!pending) return { channel, record };
  const actor = await resolveActor(pending.actorId);
  await store.requireAdmin(actor);
  await store.channel(actor, channel.id);
  await lease.check();
  if (channel.repo !== pending.previousRepo) throw new CollaborationError('Repository state needs recovery. No files have been removed.', 409);
  await native(sandbox, { action: 'inspect', directory: pending.previousDirectory, destination: pending.directory, trustApprovals, recover: true });
  await native(sandbox, { action: 'move', sessions: pending.sessions, previous: pending.previousDirectory, directory: pending.directory, repo: pending.repo, context: pending.context, name: channel.name });
  await lease.check();
  const next = { ...record, directory: pending.directory, repoPaths: { ...record.repoPaths, [pending.previousRepo.toLowerCase()]: pending.previousDirectory, [pending.repo.toLowerCase()]: pending.directory }, updatedAt: Date.now() };
  delete next.repositorySwitch;
  try {
    channel = await store.setRepository(actor, channel.id, pending, pending.previousRepo, next, pending.id);
  } catch (error) {
    // A dropped COMMIT response is not evidence that PostgreSQL rolled back.
    const [current, currentChannel] = await Promise.all([store.read(`runtime:${channel.id}`), store.channel(actor, channel.id)]);
    if (current?.repositorySwitch || current?.directory !== pending.directory || currentChannel.repo !== pending.repo) throw error;
    return { channel: currentChannel, record: current };
  }
  return { channel, record: next };
}

export async function setChannelRepository(store, actor, id, input, dependencies = {}) {
  await store.requireAdmin(actor);
  let repo;
  try { repo = validateRepoBinding({ repo: input.repo }).repo; } catch (error) { throw new CollaborationError(error.message); }
  const channel = await store.channel(actor, id);
  const { context } = validateChannel({ name: channel.name, context: input.context });
  if (channel.repo !== input.expectedRepo) throw new CollaborationError('This channel changed. Reload its repository settings.', 409);
  // Validate access even when reusing a previously checked-out repository.
  const auth = await (dependencies.authorize || repoCloneAuth)(repo, actor.id, { personalOnly: !actor.owner });
  const lock = await store.lock(id);
  if (!lock) throw new CollaborationError('Another channel operation is running. Retry shortly.', 409);
  const lease = channelLease(store, id, lock);
  let sandbox;
  try {
    let current = await store.channel(actor, id);
    let record = await store.read(`runtime:${id}`);
    if (current.repo !== input.expectedRepo) throw new CollaborationError('This channel changed. Reload its repository settings.', 409);
    if (!record?.name) return await store.setRepository(actor, id, { repo, context }, input.expectedRepo);
    sandbox = await (dependencies.getSandbox || (name => Sandbox.get({ name, resume: true })))(record.name);
    await sandbox.extendTimeout(30 * 60 * 1000);
    if (!record.quietRepositoryMove) throw new CollaborationError('Open this workspace once to install repository switching, then save its repository again.', 409);
    const native = dependencies.native || repositorySession;
    if (record.repositorySwitch) {
      // Another current admin may explicitly finish an interrupted switch using
      // their own freshly validated GitHub connection, never the demoted user's.
      recoveredRepository({ ...current, ...record.repositorySwitch }, input);
      await store.requireAdmin(actor);
      record = { ...record, repositorySwitch: { ...record.repositorySwitch, actorId: actor.id } };
      await store.write(`runtime:${id}`, record);
      ({ channel: current, record } = await finishRepositorySwitch(store, current, record, sandbox, lease, native, input.trustApprovals, dependencies.actorFor));
      if (current.repo === repo && current.context === context) return current;
      throw new CollaborationError('The previous switch finished. Reload repository settings before making another change.', 409);
    }
    const previousDirectory = record.directory || '/vercel/sandbox';
    const saved = current.repo.toLowerCase() === repo.toLowerCase() ? previousDirectory : record.repoPaths?.[repo.toLowerCase()];
    const directory = await (dependencies.checkout || prepareCheckout)(sandbox, repo, auth, saved ? { directory: saved } : {});
    await lease.check();
    const { sessions } = await native(sandbox, { action: 'inspect', directory: previousDirectory, destination: directory, trustApprovals: input.trustApprovals });
    await lease.check();
    record = { ...record, repositorySwitch: { id: randomUUID(), previousRepo: current.repo, previousDirectory, directory, repo, context, sessions, actorId: actor.id, startedAt: Date.now() } };
    await store.write(`runtime:${id}`, record);
    return (await finishRepositorySwitch(store, current, record, sandbox, lease, native, input.trustApprovals, dependencies.actorFor)).channel;
  } finally {
    if (sandbox) await (dependencies.native || repositorySession)(sandbox, { action: 'unpause' }).catch(() => {});
    lease.close();
    await store.unlock(id, lock);
  }
}

export function boundPublishInput(channel, input) {
  if (String(input?.repository) !== input?.repository || input.repository.toLowerCase() !== channel.repo.toLowerCase()) {
    throw new CollaborationError('This publish came from a different or outdated repository checkout. Reopen the workspace and publish from the currently connected repository.', 409);
  }
  const { repository, ...payload } = input;
  return payload;
}
