import { z } from 'zod';
import { randomUUID } from 'node:crypto';
import { hasPersistentStore, redisCommand } from './store.mjs';

export const maxAttachmentBytes = 1024 * 1024;
export const maxAttachmentsPerMessage = 3;
const local = new Map();

export function attachmentSummary(file) {
  return { id: file.id, name: file.name, type: file.type, size: file.size };
}

export function validateUpload(value) {
  const name = String(value?.name || '').trim().replace(/[\\/\0-\x1f\x7f]/g, '_').slice(0, 120);
  const type = String(value?.type || 'application/octet-stream').toLowerCase().slice(0, 100);
  const base64 = String(value?.base64 || '');
  if (!name || name === '.' || name === '..') throw new Error('Choose a file with a valid name.');
  if (!/^[a-z0-9!#$&^_.+-]+\/[a-z0-9!#$&^_.+-]+$/.test(type)) throw new Error('Unsupported file type.');
  if (!base64 || base64.length > Math.ceil(maxAttachmentBytes * 4 / 3) + 8 || !/^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/.test(base64)) throw new Error('File must be at most 1 MB.');
  const size = Buffer.from(base64, 'base64').length;
  if (!size || size > maxAttachmentBytes) throw new Error('File must be at most 1 MB.');
  return { id: `att_${randomUUID()}`, name, type, size, base64 };
}

export async function saveAttachment(channel, authorId, file) {
  if (process.env.VERCEL && !hasPersistentStore()) throw new Error('Shared storage is required for file attachments.');
  const value = { ...file, channel, authorId, createdAt: new Date().toISOString() };
  if (hasPersistentStore()) await redisCommand(['SET', `teamforge:attachment:${file.id}`, JSON.stringify(value), 'EX', 30 * 24 * 60 * 60]);
  else local.set(file.id, value);
  return attachmentSummary(value);
}

export async function getAttachment(id, channel) {
  if (!/^att_[a-f0-9-]{36}$/.test(String(id || ''))) return null;
  const value = hasPersistentStore()
    ? await redisCommand(['GET', `teamforge:attachment:${id}`])
    : local.get(id);
  const file = hasPersistentStore() && value ? JSON.parse(value) : value;
  return file?.channel === channel ? file : null;
}

export async function resolveAttachments(ids, channel) {
  if (!z.array(z.string()).max(maxAttachmentsPerMessage).safeParse(ids).success) throw new Error('Attach up to three files per message.');
  const unique = [...new Set(ids)];
  if (unique.length !== ids.length) throw new Error('The same file cannot be attached twice.');
  const files = await Promise.all(unique.map((id) => getAttachment(id, channel)));
  if (files.some((file) => !file)) throw new Error('An attachment is missing or is not available in this channel.');
  return files;
}

export function isTextAttachment(file) {
  return /^text\//.test(file.type) || /^(application\/json|application\/xml|application\/javascript)$/.test(file.type)
    || /\.(txt|md|markdown|csv|json|jsonl|js|jsx|ts|tsx|css|html|py|go|rs|sh|yaml|yml|sql|log|xml|toml)$/i.test(file.name);
}

export function modelContent(content, files) {
  if (!files?.length) return content;
  const notes = [];
  const images = [];
  let remaining = 24000;
  for (const file of files) {
    if (isTextAttachment(file)) {
      const decoded = Buffer.from(file.base64, 'base64').toString('utf8');
      const body = decoded.slice(0, remaining);
      remaining -= body.length;
      notes.push(`Attached file ${file.name}:\n${body}${body.length < decoded.length ? '\n[truncated]' : ''}`);
    } else if (/^image\/(png|jpeg|webp|gif)$/.test(file.type)) {
      images.push({ type: 'image_url', image_url: { url: `data:${file.type};base64,${file.base64}` } });
      notes.push(`Attached image: ${file.name}`);
    } else notes.push(`Attached file ${file.name} is available for download or a repository run; this chat model does not receive its contents.`);
  }
  const text = [content, ...notes].filter(Boolean).join('\n\n');
  return images.length ? [{ type: 'text', text }, ...images] : text;
}
