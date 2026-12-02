import { cp, mkdir, readFile, writeFile } from 'node:fs/promises';
import { createHash } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { resolve } from 'node:path';

// Only compiled public assets enter the runtime package. Production credentials
// and local runtime state are never copied into the package or static directory.
await mkdir('public', { recursive: true });
await cp('deployment/teamforge/public', 'public', { recursive: true });
const archive = resolve('public/openchamber-homegame.tgz');
execFileSync('bun', ['pm', 'pack', '--ignore-scripts', '--filename', archive, '--quiet'], { cwd: 'packages/web', stdio: 'inherit' });
const sha256 = createHash('sha256').update(await readFile(archive)).digest('hex');
const revision = process.env.TEAMFORGE_SOURCE_REVISION || process.env.VERCEL_GIT_COMMIT_SHA || `sha256:${sha256}`;
const manifest = JSON.stringify({ sha256, revision, file: 'openchamber-homegame.tgz', source: 'https://github.com/HomeGame-Studio/openchamber' });
await writeFile('public/openchamber-build.json', manifest);
await writeFile('deployment/teamforge/public/openchamber-build.json', manifest);
console.log(`Packaged HomeGame OpenChamber source revision ${revision}.`);
