import { randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { z } from 'zod';
import { channelOnboarding, requirePrivateChannel } from './channel-onboarding.mjs';
import { channelSkills } from './channel-skills.mjs';
import { CollaborationError, digest, secret, validateChannel } from './collaboration-types.mjs';

const day = 86400000;
const channelRow = row => {
  const value = {
  id: row.id, name: row.name, context: row.context, repo: row.repo,
  githubUserId: row.github_user_id, createdAt: Number(row.created_at),
  };
  if (row.system_kind) value.systemKind = row.system_kind;
  if (row.removed_at != null) value.removedAt = Number(row.removed_at);
  return value;
};
const messageRow = row => {
  const message = { id: row.id, authorId: row.author_id, content: row.content, createdAt: Number(row.created_at) };
  if (row.author != null) message.author = row.author;
  return message;
};

async function transaction(pool, run) {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const result = await run(client);
    await client.query('COMMIT');
    return result;
  } catch (error) {
    await client.query('ROLLBACK');
    throw error;
  } finally { client.release(); }
}

export async function applyCollaborationSchema(pool) {
  const schema = await readFile(new URL('./collaboration-schema.sql', import.meta.url), 'utf8');
  await transaction(pool, client => client.query(schema));
}

export function postgresCollaborationStore(pool, ephemeralStore) {
  async function channel(actor, id, client = pool, lock = false) {
    const { rows: [row] } = await client.query(`SELECT * FROM tf_channels WHERE id = $1${lock ? ' FOR UPDATE' : ''}`, [id]);
    if (!row) throw new CollaborationError('Channel not found.', 404);
    // Check membership after acquiring the channel lock: a revocation that
    // committed while this transaction waited must affect this operation.
    if (!actor.owner) {
      const access = await client.query('SELECT 1 FROM tf_memberships WHERE channel_id = $1 AND user_id = $2', [id, actor.id]);
      if (!access.rowCount) throw new CollaborationError('Channel not found.', 404);
    }
    return channelRow(row);
  }
  async function role(actor, client = pool) {
    if (actor.owner) return 'owner';
    const { rows: [member] } = await client.query('SELECT role FROM tf_members WHERE id=$1', [actor.id]);
    return member?.role || 'member';
  }
  async function requireAdmin(actor, client = pool) {
    if (!['owner', 'admin'].includes(await role(actor, client))) throw new CollaborationError('Only workspace admins can do that.', 403);
  }
  // Serialize permission changes with privileged DB writes, then read current roles.
  // A stale browser or an in-flight request cannot restore a demoted admin's rights.
  async function adminTransaction(actor, run) {
    return transaction(pool, async client => {
      await client.query('SELECT pg_advisory_xact_lock(194827, 1)');
      await requireAdmin(actor, client);
      return run(client);
    });
  }
  const configuredOwner = member => member.id === process.env.TEAMFORGE_OWNER_USER_ID ||
    Boolean(member.email && member.email === process.env.TEAMFORGE_OWNER_EMAIL?.trim().toLowerCase());
  const store = {
    role,
    requireAdmin,
    async setRole(actor, id, subject, value) {
      if (!['admin', 'member'].includes(value)) throw new CollaborationError('Choose Admin or Member.');
      if (subject === actor.id) throw new CollaborationError('Ask another admin to change your role.', 403);
      return adminTransaction(actor, async client => {
        await channel(actor, id, client, true);
        const { rows: [member] } = await client.query(`SELECT m.* FROM tf_members m JOIN tf_memberships a ON a.user_id=m.id
          WHERE a.channel_id=$1 AND m.id=$2`, [id, subject]);
        if (!member) throw new CollaborationError('Channel member not found.', 404);
        if (configuredOwner(member)) throw new CollaborationError('The workspace owner role cannot be changed.', 403);
        await client.query('UPDATE tf_members SET role=$2 WHERE id=$1', [subject, value]);
        return { id: subject, role: value };
      });
    },
    ...channelSkills(pool, channel, transaction),
    ...channelOnboarding(pool, { transaction, adminTransaction, channel, channelRow }),
    key: suffix => ephemeralStore.key(suffix),
    async read(suffix) {
      if (!suffix.startsWith('runtime:')) return ephemeralStore.read(suffix);
      const { rows } = await pool.query('SELECT data FROM tf_runtimes WHERE channel_id = $1', [suffix.slice(8)]);
      return rows[0]?.data ?? null;
    },
    async write(suffix, value, ...options) {
      if (!suffix.startsWith('runtime:')) return ephemeralStore.write(suffix, value, ...options);
      if (options.length) throw new CollaborationError('Runtime records do not support expiration or conditional writes.');
      await pool.query(`INSERT INTO tf_runtimes (channel_id, data) VALUES ($1, $2::jsonb)
        ON CONFLICT (channel_id) DO UPDATE SET data = EXCLUDED.data`, [suffix.slice(8), JSON.stringify(value)]);
      return 'OK';
    },
    channel: (actor, id) => channel(actor, id),
    async list(actor, { removed = false } = {}) {
      const { rows } = await pool.query(`SELECT c.* FROM tf_channels c
        WHERE ($1::boolean OR EXISTS (SELECT 1 FROM tf_memberships m WHERE m.channel_id = c.id AND m.user_id = $2))
        AND (c.removed_at IS NOT NULL) = $3
        ORDER BY c.created_at, c.id`, [Boolean(actor.owner), actor.id, removed]);
      return rows.map(channelRow);
    },
    async removeChannel(actor, id, confirmation) {
      return adminTransaction(actor, async client => {
        const current = await channel(actor, id, client, true);
        requirePrivateChannel(current);
        if (confirmation !== current.name) throw new CollaborationError('Type the channel name to confirm removal.');
        const { rows: [row] } = await client.query('UPDATE tf_channels SET removed_at=COALESCE(removed_at,$2) WHERE id=$1 RETURNING *', [id, Date.now()]);
        return channelRow(row);
      });
    },
    async restoreChannel(actor, id) {
      return adminTransaction(actor, async client => {
        await channel(actor, id, client, true);
        const { rows: [row] } = await client.query('UPDATE tf_channels SET removed_at=NULL WHERE id=$1 RETURNING *', [id]);
        return channelRow(row);
      });
    },
    async create(actor, input) {
      return adminTransaction(actor, async client => {
        const row = { ...validateChannel(input), id: randomUUID(), repo: input.repo || '', githubUserId: actor.id, createdAt: Date.now() };
        const result = await client.query(`INSERT INTO tf_channels (id, name, context, repo, github_user_id, created_at)
          VALUES ($1, $2, $3, $4, $5, $6) ON CONFLICT (name) DO NOTHING`,
        [row.id, row.name, row.context, row.repo, row.githubUserId, row.createdAt]);
        if (!result.rowCount) throw new CollaborationError('That channel name is already in use.', 409);
        if (!actor.owner) {
          await client.query('INSERT INTO tf_memberships (channel_id, user_id) VALUES ($1, $2)', [row.id, actor.id]);
        }
        return row;
      });
    },
    async setRepository(actor, id, input, expectedRepo, runtime, operationId) {
      return adminTransaction(actor, async client => {
        const previous = await channel(actor, id, client, true);
        requirePrivateChannel(previous);
        if (previous.repo !== expectedRepo) throw new CollaborationError('This channel changed. Reload its repository settings.', 409);
        const { context } = validateChannel({ name: previous.name, context: input.context });
        if (operationId) {
          const { rows: [current] } = await client.query('SELECT data FROM tf_runtimes WHERE channel_id=$1 FOR UPDATE', [id]);
          if (current?.data?.repositorySwitch?.id !== operationId) throw new CollaborationError('Repository switch ownership changed. Reopen the workspace.', 409);
        }
        const { rows: [row] } = await client.query('UPDATE tf_channels SET repo=$2, context=$3, github_user_id=$4 WHERE id=$1 RETURNING *', [id, input.repo, context, actor.id]);
        if (runtime) await client.query('UPDATE tf_runtimes SET data=$2::jsonb WHERE channel_id=$1', [id, JSON.stringify(runtime)]);
        return channelRow(row);
      });
    },
    async invite(actor, id, email) {
      return adminTransaction(actor, async client => {
        await channel(actor, id, client, true);
        if (!z.string().max(254).regex(/^[^\s@]+@[^\s@]+\.[^\s@]+$/).safeParse(email).success) {
          throw new CollaborationError('Enter a valid email address.');
        }
        const token = secret();
        const now = Date.now();
        await client.query('INSERT INTO tf_invites (token_hash, channel_id, email, expires_at) VALUES ($1, $2, $3, $4)',
          [digest(token), id, email.toLowerCase(), now + day]);
        return token;
      });
    },
    async accept(actor, token) {
      return transaction(pool, async client => {
        const hash = digest(token);
        const { rows: [invite] } = await client.query('SELECT * FROM tf_invites WHERE token_hash = $1 FOR UPDATE', [hash]);
        if (!invite || Number(invite.expires_at) <= Date.now()) throw new CollaborationError('This invitation expired or was already used.', 410);
        if (invite.email !== (actor.email || '')) throw new CollaborationError('Sign in with the email address this invitation was sent to.', 403);
        const { rows: [row] } = await client.query('SELECT * FROM tf_channels WHERE id = $1 FOR UPDATE', [invite.channel_id]);
        if (!row) throw new CollaborationError('Channel not found.', 404);
        await client.query(`INSERT INTO tf_members (id, name, email) VALUES ($1, $2, $3)
          ON CONFLICT (id) DO UPDATE SET name = EXCLUDED.name, email = EXCLUDED.email`, [actor.id, actor.name ?? null, actor.email ?? null]);
        await client.query('INSERT INTO tf_memberships (channel_id, user_id) VALUES ($1, $2) ON CONFLICT DO NOTHING', [row.id, actor.id]);
        await client.query('DELETE FROM tf_invites WHERE token_hash = $1', [hash]);
        return channelRow(row);
      });
    },
    async members(actor, id) {
      await channel(actor, id);
      const { rows } = await pool.query(`SELECT m.* FROM tf_members m
        JOIN tf_memberships a ON a.user_id = m.id WHERE a.channel_id = $1 ORDER BY m.id`, [id]);
      return rows.map(row => {
        const member = { id: row.id, role: configuredOwner(row) ? 'owner' : row.role };
        if (row.name != null) member.name = row.name;
        if (row.email != null) member.email = row.email;
        return member;
      });
    },
    async revoke(actor, id, subject) {
      if (subject === actor.id) throw new CollaborationError('Ask another admin to remove your access.', 403);
      await adminTransaction(actor, async client => {
        requirePrivateChannel(await channel(actor, id, client, true));
        const { rows: [member] } = await client.query('SELECT * FROM tf_members WHERE id=$1', [subject]);
        if (member && configuredOwner(member)) throw new CollaborationError('The owner always has channel access.', 403);
        await client.query('DELETE FROM tf_channel_grants WHERE channel_id=$1 AND email=$2', [id, member?.email || '']);
        await client.query('DELETE FROM tf_memberships WHERE channel_id = $1 AND user_id = $2', [id, subject]);
      });
    },
    async messages(actor, id) {
      await channel(actor, id);
      const { rows } = await pool.query(`SELECT * FROM (
        SELECT * FROM tf_messages WHERE channel_id = $1 ORDER BY ordinal DESC LIMIT 200
      ) recent ORDER BY ordinal`, [id]);
      return rows.map(messageRow);
    },
    async post(actor, id, input) {
      return transaction(pool, async client => {
        await channel(actor, id, client, true);
        const content = String(input.content || '').trim();
        if (!content || content.length > 32000 || !/^[\w-]{8,100}$/.test(input.requestId || '')) throw new CollaborationError('Enter a message and retry.');
        const now = Date.now();
        await client.query('DELETE FROM tf_requests WHERE channel_id = $1 AND expires_at <= $2', [id, now]);
        const { rows: [old] } = await client.query('SELECT message FROM tf_requests WHERE channel_id = $1 AND author_id = $2 AND request_id = $3', [id, actor.id, input.requestId]);
        if (old) {
          if (old.message.content !== content) throw new CollaborationError('This message identifier was already used. Please retry.', 409);
          return old.message;
        }
        const message = { id: randomUUID(), authorId: actor.id, author: actor.name, content, createdAt: now };
        await client.query('INSERT INTO tf_messages (id, channel_id, author_id, author, content, created_at) VALUES ($1, $2, $3, $4, $5, $6)',
          [message.id, id, actor.id, actor.name ?? null, content, now]);
        await client.query('INSERT INTO tf_requests (channel_id, author_id, request_id, message, expires_at) VALUES ($1, $2, $3, $4::jsonb, $5)',
          [id, actor.id, input.requestId, JSON.stringify(message), now + day]);
        await client.query(`DELETE FROM tf_messages WHERE channel_id = $1 AND ordinal IN (
          SELECT ordinal FROM tf_messages WHERE channel_id = $1 ORDER BY ordinal DESC OFFSET 500
        )`, [id]);
        return message;
      });
    },
    async ticket(actor, id) {
      await channel(actor, id);
      const token = secret();
      const identity = { id: actor.id, name: actor.name };
      if (actor.sessionId) identity.sessionId = actor.sessionId;
      await ephemeralStore.write(`ticket:${digest(token)}`, { actor: identity, channel: id }, 'EX', 60);
      return token;
    },
    consume: (id, token) => ephemeralStore.consume(id, token),
    lock: id => ephemeralStore.lock(id),
    renew: (id, token) => ephemeralStore.renew(id, token),
    unlock: (id, token) => ephemeralStore.unlock(id, token),
  };
  return store;
}
