import { randomUUID } from 'node:crypto';
import { z } from 'zod';
import { CollaborationError, digest, secret } from './collaboration-types.mjs';

const minute = 60000;
const emailSchema = z.string().trim().max(254).regex(/^[^\s@]+@[^\s@]+\.[^\s@]+$/).transform(value => value.toLowerCase());
const challengeSchema = z.string().regex(/^[A-Za-z0-9_-]{43}$/);
export function requirePrivateChannel(channel) {
  if (channel.systemKind === 'welcome') throw new CollaborationError('The welcome channel is available to every approved teammate and cannot be changed this way.', 403);
}
function recipient(actor) {
  const email = emailSchema.safeParse(actor.email);
  if (!actor.id || !actor.sessionId || !email.success) throw new CollaborationError('Sign in with your verified email to continue.', 403);
  return email.data;
}
async function saveMember(client, actor) {
  await client.query(`INSERT INTO tf_members (id, name, email) VALUES ($1, $2, $3)
    ON CONFLICT (id) DO UPDATE SET name=EXCLUDED.name, email=EXCLUDED.email`, [actor.id, actor.name ?? null, actor.email]);
}

// Actors reach this module only after the portal verifies their Clerk account.
// All grant operations lock channel -> grant -> challenge, matching revocation.
export function channelOnboarding(pool, { transaction, adminTransaction, channel, channelRow }) {
  async function lockedGrant(client, actor, id) {
    const email = recipient(actor);
    const { rows: [candidate] } = await client.query('SELECT channel_id FROM tf_channel_grants WHERE id=$1 AND email=$2', [id, email]);
    if (!candidate) throw new CollaborationError('This channel invitation expired or was already used.', 410);
    const current = await channel({ owner: true }, candidate.channel_id, client, true);
    requirePrivateChannel(current);
    if (current.removedAt) throw new CollaborationError('This channel is no longer accepting invitations.', 410);
    const { rows: [grant] } = await client.query('SELECT * FROM tf_channel_grants WHERE id=$1 AND email=$2 FOR UPDATE', [id, email]);
    if (!grant || Number(grant.expires_at) <= Date.now()) throw new CollaborationError('This channel invitation expired or was already used.', 410);
    return { grant, current };
  }
  return {
    async ensureWelcome(actor) {
      recipient(actor);
      return transaction(pool, async client => {
        await client.query('SELECT pg_advisory_xact_lock(194827, 2)');
        let { rows: [row] } = await client.query("SELECT * FROM tf_channels WHERE system_kind='welcome'");
        if (!row) {
          // Never adopt a similarly named channel, even if it currently has no members.
          let name = 'welcome';
          while (!row) {
            const result = await client.query(`INSERT INTO tf_channels (id,name,context,repo,github_user_id,created_at,system_kind)
              VALUES ($1,$2,$3,'',$4,$5,'welcome') ON CONFLICT (name) DO NOTHING RETURNING *`,
            [randomUUID(), name, 'Welcome to Teamforge. Accept your pending channel invitations here. Other channels stay private.', actor.id, Date.now()]);
            row = result.rows[0];
            name = 'welcome-' + randomUUID();
          }
        }
        await saveMember(client, actor);
        await client.query('INSERT INTO tf_memberships (channel_id,user_id) VALUES ($1,$2) ON CONFLICT DO NOTHING', [row.id, actor.id]);
        return channelRow(row);
      });
    },
    async createGrant(actor, id, inputEmail) {
      const parsed = emailSchema.safeParse(inputEmail);
      if (!parsed.success) throw new CollaborationError('Enter a valid email address.');
      return adminTransaction(actor, async client => {
        const current = await channel(actor, id, client, true);
        requirePrivateChannel(current);
        if (current.removedAt) throw new CollaborationError('Restore this channel before inviting teammates.', 409);
        const { rowCount } = await client.query(`SELECT 1 FROM tf_memberships a JOIN tf_members m ON m.id=a.user_id
          WHERE a.channel_id=$1 AND lower(m.email)=$2`, [id, parsed.data]);
        if (rowCount) throw new CollaborationError('This teammate already has channel access.', 409);
        // A replacement invitation invalidates all outstanding challenges for the old one.
        await client.query('DELETE FROM tf_channel_grants WHERE channel_id=$1 AND (email=$2 OR expires_at <= $3)', [id, parsed.data, Date.now()]);
        const grant = { id: randomUUID(), channel: { id: current.id, name: current.name }, expiresAt: Date.now() + 24 * 60 * minute };
        await client.query('INSERT INTO tf_channel_grants (id,channel_id,email,created_by,expires_at) VALUES ($1,$2,$3,$4,$5)',
          [grant.id, id, parsed.data, actor.id, grant.expiresAt]);
        return grant;
      });
    },
    async pendingGrants(actor) {
      const email = recipient(actor);
      const { rows } = await pool.query(`SELECT g.id, g.expires_at, c.id AS channel_id, c.name FROM tf_channel_grants g
        JOIN tf_channels c ON c.id=g.channel_id
        WHERE g.email=$1 AND g.expires_at>$2 AND c.removed_at IS NULL AND c.system_kind IS NULL
        AND NOT EXISTS (SELECT 1 FROM tf_memberships m WHERE m.channel_id=c.id AND m.user_id=$3)
        ORDER BY c.created_at, g.id`, [email, Date.now(), actor.id]);
      return rows.map(row => ({ id: row.id, channel: { id: row.channel_id, name: row.name }, expiresAt: Number(row.expires_at) }));
    },
    async beginGrant(actor, id) {
      return transaction(pool, async client => {
        const { grant } = await lockedGrant(client, actor, id);
        await client.query('DELETE FROM tf_grant_challenges WHERE grant_id=$1 AND (expires_at <= $2 OR (actor_id=$3 AND session_id=$4))',
          [id, Date.now(), actor.id, actor.sessionId]);
        const challenge = secret();
        const expiresAt = Math.min(Number(grant.expires_at), Date.now() + 5 * minute);
        await client.query('INSERT INTO tf_grant_challenges (token_hash,grant_id,actor_id,session_id,expires_at) VALUES ($1,$2,$3,$4,$5)',
          [digest(challenge), id, actor.id, actor.sessionId, expiresAt]);
        return { challenge, expiresAt };
      });
    },
    async acceptGrant(actor, id, challenge) {
      recipient(actor);
      // Clerk fva is a signed age in minutes; missing, negative and malformed ages fail closed.
      if (!Number.isInteger(actor.firstFactorAge) || actor.firstFactorAge < 0 || actor.firstFactorAge > 5) {
        throw new CollaborationError('Verify a new email code, then accept this channel invitation.', 403);
      }
      const proof = challengeSchema.safeParse(challenge);
      if (!proof.success) throw new CollaborationError('Send a new email code to continue.', 410);
      return transaction(pool, async client => {
        const { current } = await lockedGrant(client, actor, id);
        const { rows: [pending] } = await client.query(`SELECT * FROM tf_grant_challenges
          WHERE token_hash=$1 AND grant_id=$2 AND actor_id=$3 AND session_id=$4 FOR UPDATE`,
        [digest(proof.data), id, actor.id, actor.sessionId]);
        if (!pending || Number(pending.expires_at) <= Date.now()) throw new CollaborationError('This verification expired. Send a new email code.', 410);
        await saveMember(client, actor);
        await client.query('INSERT INTO tf_memberships (channel_id,user_id) VALUES ($1,$2) ON CONFLICT DO NOTHING', [current.id, actor.id]);
        // Membership and consumption commit together; retries cannot reuse the proof.
        await client.query('DELETE FROM tf_channel_grants WHERE id=$1', [id]);
        return current;
      });
    },
  };
}
