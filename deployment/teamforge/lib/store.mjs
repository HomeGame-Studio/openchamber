import { mkdir, readFile, rename, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const localPath = join(fileURLToPath(new URL('.', import.meta.url)), '..', 'data', 'teamforge.json');
const memory = { channels: {}, messages: {}, bindings: {}, initialized: false };

const defaults = [
  { name: 'general', visibility: 'team', description: 'Team updates and announcements' },
  { name: 'build-room', visibility: 'team', description: 'Build together in one shared thread' },
  { name: 'model-lab', visibility: 'private', description: 'Compare models, prompts, and routing' },
];

function emptyWorkspace() {
  return {
    channels: Object.fromEntries(defaults.map((channel) => [channel.name, { ...channel }])),
    messages: Object.fromEntries(defaults.map((channel) => [channel.name, []])),
    bindings: {},
  };
}

function redisConfig() {
  const url = process.env.KV_REST_API_URL || process.env.UPSTASH_REDIS_REST_URL;
  const token = process.env.KV_REST_API_TOKEN || process.env.UPSTASH_REDIS_REST_TOKEN;
  return url && token ? { url: url.replace(/\/$/, ''), token } : null;
}

export async function redisCommand(command) {
  const config = redisConfig();
  if (!config) return null;
  const response = await fetch(config.url, {
    method: 'POST',
    headers: { authorization: `Bearer ${config.token}`, 'content-type': 'application/json' },
    body: JSON.stringify(command),
    signal: AbortSignal.timeout(12000),
  });
  if (!response.ok) throw new Error(`Workspace store returned ${response.status}.`);
  const body = await response.json();
  if (body.error) throw new Error('The workspace store rejected a request.');
  return body.result ?? null;
}

export function hasPersistentStore() { return Boolean(redisConfig()); }

async function readWorkspace() {
  const redis = redisConfig();
  if (redis) {
    const value = await redisCommand(['GET', 'teamforge:workspace']);
    return value ? JSON.parse(value) : emptyWorkspace();
  }
  if (process.env.VERCEL) {
    if (!memory.initialized) {
      Object.assign(memory, emptyWorkspace(), { initialized: true });
    }
    return { channels: memory.channels, messages: memory.messages, bindings: memory.bindings };
  }
  try {
    return JSON.parse(await readFile(localPath, 'utf8'));
  } catch {
    return emptyWorkspace();
  }
}

async function writeWorkspace(workspace) {
  const redis = redisConfig();
  if (redis) {
    await redisCommand(['SET', 'teamforge:workspace', JSON.stringify(workspace)]);
    return;
  }
  try {
    await mkdir(dirname(localPath), { recursive: true });
    const tempPath = `${localPath}.tmp`;
    await writeFile(tempPath, JSON.stringify(workspace, null, 2));
    await rename(tempPath, localPath);
  } catch {
    memory.channels = workspace.channels;
    memory.messages = workspace.messages;
    memory.bindings = workspace.bindings || {};
    memory.initialized = true;
  }
}

function normalize(workspace) {
  const base = emptyWorkspace();
  return {
    channels: { ...base.channels, ...(workspace?.channels || {}) },
    messages: { ...base.messages, ...(workspace?.messages || {}) },
    bindings: { ...(workspace?.bindings || {}) },
  };
}

export function storageMode() {
  if (redisConfig()) return 'redis';
  if (process.env.VERCEL) return 'memory';
  return 'local';
}

export async function listChannels() {
  const workspace = normalize(await readWorkspace());
  return Object.values(workspace.channels);
}

export async function listMessages(channel, limit = 100) {
  const workspace = normalize(await readWorkspace());
  const legacy = workspace.messages[channel] || [];
  if (!redisConfig()) return legacy.slice(-limit);
  const values = await redisCommand(['LRANGE', `teamforge:messages:${channel}`, -limit, -1]);
  const recent = Array.isArray(values) ? values.map((value) => JSON.parse(value)) : [];
  return [...legacy, ...recent].slice(-limit);
}

export async function appendMessage(channel, message) {
  if (redisConfig()) {
    await redisCommand(['RPUSH', `teamforge:messages:${channel}`, JSON.stringify(message)]);
    await redisCommand(['LTRIM', `teamforge:messages:${channel}`, -500, -1]);
    return message;
  }
  const workspace = normalize(await readWorkspace());
  workspace.messages[channel] ||= [];
  workspace.messages[channel].push(message);
  workspace.messages[channel] = workspace.messages[channel].slice(-500);
  await writeWorkspace(workspace);
  return message;
}

export async function getRepoBinding(channel) {
  if (redisConfig()) {
    const value = await redisCommand(['GET', `teamforge:repo:${channel}`]);
    return value ? JSON.parse(value) : null;
  }
  return normalize(await readWorkspace()).bindings[channel] || null;
}

export async function setRepoBinding(channel, binding) {
  if (process.env.VERCEL && !redisConfig()) throw new Error('Persistent storage is required to connect a repository.');
  if (redisConfig()) {
    await redisCommand(['SET', `teamforge:repo:${channel}`, JSON.stringify(binding)]);
    return binding;
  }
  const workspace = normalize(await readWorkspace());
  workspace.bindings[channel] = binding;
  await writeWorkspace(workspace);
  return binding;
}
