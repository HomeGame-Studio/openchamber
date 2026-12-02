import { createClerkClient } from '@clerk/backend';
import { CollaborationError } from './collaboration-types.mjs';

export async function actorFor(userId) {
  const clerk = createClerkClient({ secretKey: process.env.CLERK_SECRET_KEY });
  let user;
  try { user = await clerk.users.getUser(userId); }
  catch (error) { if (error.status === 404) throw new CollaborationError('This account no longer has workspace access.', 401); throw error; }
  if (user.banned || user.locked) throw new CollaborationError('This account cannot access the workspace. Contact its administrator.', 403);
  const primary = user.primaryEmailAddress;
  if (primary?.verification?.status !== 'verified') throw new CollaborationError('Verify your email before joining this workspace.', 403);
  const email = primary.emailAddress.toLowerCase();
  const owner = userId === process.env.TEAMFORGE_OWNER_USER_ID || email === process.env.TEAMFORGE_OWNER_EMAIL?.trim().toLowerCase();
  return { id: userId, email, name: user.fullName || user.firstName || primary.emailAddress, owner };
}


// Workspace cookies remain subordinate to the account and sign-in that opened them.
export async function runtimeActor(identity) {
  const actor = await actorFor(identity.id);
  if (!identity.sessionId) throw new CollaborationError('Reopen this workspace from Back to channels to refresh your sign-in.', 401);
  const clerk = createClerkClient({ secretKey: process.env.CLERK_SECRET_KEY });
  let session;
  try { session = await clerk.sessions.getSession(identity.sessionId); }
  catch (error) { if (error.status === 404) throw new CollaborationError('Your sign-in ended. Reopen the workspace after signing in.', 401); throw error; }
  if (session.status !== 'active' || session.userId !== actor.id || session.expireAt <= Date.now()) {
    throw new CollaborationError('Your sign-in ended. Reopen the workspace after signing in.', 401);
  }
  return { ...actor, sessionId: identity.sessionId };
}

// Role management must also work for accounts that cannot currently sign in.
export async function assertRoleTarget(userId) {
  if (userId === process.env.TEAMFORGE_OWNER_USER_ID) throw new CollaborationError('The workspace owner role cannot be changed.', 403);
  const clerk = createClerkClient({ secretKey: process.env.CLERK_SECRET_KEY });
  let user;
  try { user = await clerk.users.getUser(userId); }
  catch (error) { if (error.status === 404) return; throw error; }
  const primary = user.primaryEmailAddress;
  if (primary?.verification?.status === 'verified' && primary.emailAddress.toLowerCase() === process.env.TEAMFORGE_OWNER_EMAIL?.trim().toLowerCase()) {
    throw new CollaborationError('The workspace owner role cannot be changed.', 403);
  }
}
