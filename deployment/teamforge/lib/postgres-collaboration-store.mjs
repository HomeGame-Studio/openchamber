import { randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { z } from 'zod';
import { channelSkills } from './channel-skills.mjs';
import { CollaborationError, digest, secret, validateChannel } from './collaboration-types.mjs';

const day = 86400000;
const channelRow = row => ({
  id: row.id, name: row.name, context: row.context, repo: row.repo,
  githubUserId: row.github_user_id, createdAt: Number(row.created_at),
});
const messageRow = row => {
  const message = { id: row.id, authorId: row.author_id, content: row.content, createdAt: Number(row.created_at) };
  if (row.author != null) message.author = row.author;
  return message;
};
const owner = actor => {
  if (!actor.owner) throw new CollaborationError('Only the workspace owner can do that.', 403);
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
  const store = {
    ...channelSkills(pool, channel, transaction),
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
    async list(actor) {
      const { rows } = await pool.query(`SELECT c.* FROM tf_channels c
        WHERE $1::boolean OR EXISTS (SELECT 1 FROM tf_memberships m WHERE m.channel_id = c.id AND m.user_id = $2)
        ORDER BY c.created_at, c.id`, [Boolean(actor.owner), actor.id]);
      return rows.map(channelRow);
    },
    async create(actor, input) {
      owner(actor);
      const row = { ...validateChannel(input), id: randomUUID(), repo: input.repo || '', githubUserId: actor.id, createdAt: Date.now() };
      const result = await pool.query(`INSERT INTO tf_channels (id, name, context, repo, github_user_id, created_at)
        VALUES ($1, $2, $3, $4, $5, $6) ON CONFLICT (name) DO NOTHING`,
      [row.id, row.name, row.context, row.repo, row.githubUserId, row.createdAt]);
      if (!result.rowCount) throw new CollaborationError('That channel name is already in use.', 409);
      return row;
    },
    async setRepository(actor, id, input, expectedRepo, runtime, operationId) {
      owner(actor);
      return transaction(pool, async client => {
        const previous = await channel(actor, id, client, true);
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
      owner(actor);
      return transaction(pool, async client => {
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
        const member = { id: row.id };
        if (row.name != null) member.name = row.name;
        if (row.email != null) member.email = row.email;
        return member;
      });
    },
    async revoke(actor, id, subject) {
      owner(actor);
      await transaction(pool, async client => {
        await channel(actor, id, client, true);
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
      await ephemeralStore.write(`ticket:${digest(token)}`, { actor: { id: actor.id, name: actor.name }, channel: id }, 'EX', 60);
      return token;
    },
    consume: (id, token) => ephemeralStore.consume(id, token),
    lock: id => ephemeralStore.lock(id),
    renew: (id, token) => ephemeralStore.renew(id, token),
    unlock: (id, token) => ephemeralStore.unlock(id, token),
  };
  return store;
}
