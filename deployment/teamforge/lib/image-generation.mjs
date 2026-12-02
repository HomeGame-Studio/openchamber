import { CollaborationError } from './collaboration-types.mjs';

export const DEFAULT_IMAGE_MODEL = 'vercel/bfl/flux-2-klein-4b';

// This function also runs as a standalone builder script; keep its dependencies
// inside the function and send only the two image preferences to the settings API.
export async function configureImageSettings({ enable = false, defaultModel = 'vercel/bfl/flux-2-klein-4b', fetchImpl = fetch, waitImpl = ms => new Promise(resolve => setTimeout(resolve, ms)) } = {}) {
  const base = 'http://127.0.0.1:3000';
  async function request(path, options = {}) {
    const response = await fetchImpl(base + path, {
      ...options, redirect: 'error', signal: options.signal ?? AbortSignal.timeout(15000),
      headers: { origin: base, 'content-type': 'application/json', 'x-opencode-directory': '/vercel/sandbox' },
    });
    if (!response.ok) throw new Error(`Image configuration request failed (HTTP ${response.status}).`);
    try { return await response.json(); }
    catch { throw new Error('Image configuration returned invalid JSON.'); }
  }
  const settings = await request('/api/config/settings');
  if (!settings || Object.getPrototypeOf(settings) !== Object.prototype) throw new Error('Image settings are unavailable.');
  const selected = settings.agentImageModel;
  if (selected != null && (String(selected) !== selected || (selected && !/^[^/\s]+\/\S+$/.test(selected)))) throw new Error('The selected image model is invalid.');
  if (settings.agentImageToolEnabled === false && !enable) return { enabled: false, model: selected || null, changed: false };
  const changes = {};
  if (settings.agentImageToolEnabled !== true) changes.agentImageToolEnabled = true;
  const model = selected || defaultModel;
  if (!selected) {
    const signal = AbortSignal.timeout(10000);
    let available = false;
    for (let attempt = 0; attempt < 20; attempt++) {
      signal.throwIfAborted();
      const catalog = await request('/api/model?types=image', { signal });
      if (!Array.isArray(catalog?.data)) throw new Error('Image model catalog is invalid.');
      available = catalog.data.some(row => row?.type === 'image' && row.providerID === 'vercel' && `${row.providerID}/${row.modelID}` === defaultModel);
      if (available) break;
      if (attempt < 19) await waitImpl(250);
    }
    if (!available) {
      throw new Error('The default Gateway image model is not available. Retry after the model catalog is ready.');
    }
    changes.agentImageModel = model;
  }
  if (!Object.keys(changes).length) return { enabled: true, model, changed: false };
  await request('/api/config/settings', { method: 'PUT', body: JSON.stringify(changes) });
  const saved = await request('/api/config/settings');
  if (saved?.agentImageToolEnabled !== true || saved.agentImageModel !== model) throw new Error('Image preferences could not be verified after saving.');
  return { enabled: true, model, changed: true };
}

export async function configureImageGeneration(sandbox, { enable = false } = {}) {
  const script = `(${configureImageSettings.toString()})(JSON.parse(process.argv[1])).then(result => console.log(JSON.stringify(result))).catch(() => { console.error('Could not configure image generation through OpenChamber settings.'); process.exitCode = 1; });`;
  try {
    const command = await sandbox.asUser('builder').runCommand({
      cmd: 'node', args: ['-e', script, JSON.stringify({ enable, defaultModel: DEFAULT_IMAGE_MODEL })], timeoutMs: 65000,
    });
    if (command.exitCode === 0) return JSON.parse(await command.stdout());
  } catch { /* SDK errors can contain credentials; return only the message below. */ }
  throw new CollaborationError('Could not configure image generation. Check the running workspace and Gateway image catalog.', 503);
}
