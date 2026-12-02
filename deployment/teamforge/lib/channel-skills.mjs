import { randomUUID } from 'node:crypto';
import { z } from 'zod';
import { CollaborationError } from './collaboration-types.mjs';

const definition = z.object({
  name: z.string().trim().regex(/^[a-z][a-z0-9]*(?:-[a-z0-9]+)*$/).max(55),
  description: z.string().trim().min(1).max(500),
  instructions: z.string().trim().min(1).max(32000),
});
const revision = z.number().int().positive();
export function validateSkill(input) {
  const result = definition.safeParse(input);
  if (!result.success) throw new CollaborationError('Use a lowercase skill name with hyphens, a description (up to 500 characters), and instructions (up to 32,000 characters).');
  return result.data;
}
const row = value => ({ id: value.id, name: value.name, description: value.description, instructions: value.instructions,
  revision: value.revision, updatedBy: value.updated_by, updatedAt: Number(value.updated_at) });

export function channelSkills(pool, channel, transaction) {
  async function locked(client, actor, id) { await channel(actor, id, client, true); }
  async function insert(client, actor, id, value) {
    const count = await client.query('SELECT count(*)::int AS n FROM tf_skills WHERE channel_id=$1', [id]);
    if (count.rows[0].n >= 100) throw new CollaborationError('This channel has reached its limit of 100 shared skills.', 409);
    const saved = await client.query(`INSERT INTO tf_skills (id,channel_id,name,description,instructions,revision,updated_by,updated_at)
      VALUES ($1,$2,$3,$4,$5,1,$6,$7) ON CONFLICT (channel_id,name) DO NOTHING RETURNING *`,
    [randomUUID(), id, value.name, value.description, value.instructions, actor.name || actor.id, Date.now()]);
    if (!saved.rowCount) throw new CollaborationError('A skill with this name already exists in that channel. Choose another name.', 409);
    return row(saved.rows[0]);
  }
  return {
    async skills(actor, id) {
      return transaction(pool, async client => {
        await locked(client, actor, id);
        const result = await client.query('SELECT * FROM tf_skills WHERE channel_id=$1 ORDER BY name', [id]);
        return result.rows.map(row);
      });
    },
    async saveSkill(actor, id, input) {
      const value = validateSkill(input);
      return transaction(pool, async client => {
        await locked(client, actor, id);
        if (!input.id) return insert(client, actor, id, value);
        if (!revision.safeParse(input.revision).success) throw new CollaborationError('Reload the skill before editing.', 409);
        const saved = await client.query(`UPDATE tf_skills SET name=$4,description=$5,instructions=$6,revision=revision+1,updated_by=$7,updated_at=$8
          WHERE channel_id=$1 AND id=$2 AND revision=$3 RETURNING *`,
        [id, input.id, input.revision, value.name, value.description, value.instructions, actor.name || actor.id, Date.now()]);
        if (!saved.rowCount) throw new CollaborationError('A teammate changed or deleted this skill. Reload it before saving.', 409);
        return row(saved.rows[0]);
      }).catch(error => {
        if (error.code === '23505') throw new CollaborationError('A skill with this name already exists.', 409);
        throw error;
      });
    },
    async deleteSkill(actor, id, input) {
      return transaction(pool, async client => {
        await locked(client, actor, id);
        if (!revision.safeParse(input.revision).success) throw new CollaborationError('Reload the skill before deleting.', 409);
        const result = await client.query('DELETE FROM tf_skills WHERE channel_id=$1 AND id=$2 AND revision=$3', [id, input.id, input.revision]);
        if (!result.rowCount) throw new CollaborationError('A teammate changed or deleted this skill. Reload it before deleting.', 409);
      });
    },
    async shareSkill(actor, id, input) {
      if (!input.target || input.target === id) throw new CollaborationError('Choose another channel to share with.');
      if (!revision.safeParse(input.revision).success) throw new CollaborationError('Reload the skill before sharing.', 409);
      return transaction(pool, async client => {
        for (const selected of [id, input.target].sort()) await locked(client, actor, selected);
        const result = await client.query('SELECT * FROM tf_skills WHERE channel_id=$1 AND id=$2 AND revision=$3', [id, input.id, input.revision]);
        if (!result.rowCount) throw new CollaborationError('The skill changed. Reload it before sharing.', 409);
        return insert(client, actor, input.target, row(result.rows[0]));
      });
    },
  };
}
