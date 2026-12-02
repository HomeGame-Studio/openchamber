import { mkdir, mkdtemp, readFile, copyFile, chmod, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createHash } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { writeFile } from 'node:fs/promises';

const version = '2.106.0';
const archive = `gh_${version}_linux_amd64.tar.gz`;
const base = `https://github.com/cli/cli/releases/download/v${version}`;
async function download(url) {
  for (let attempt = 0; attempt < 3; attempt++) {
    try {
      const response = await fetch(url, { signal: AbortSignal.timeout(30000) });
      if (response.ok) return response;
      throw new Error(`GitHub CLI download returned HTTP ${response.status}`);
    } catch (error) {
      if (attempt === 2) throw error;
      await new Promise(resolve => setTimeout(resolve, 1000 * (attempt + 1)));
    }
  }
}
const temp = await mkdtemp(join(tmpdir(), 'teamforge-gh-build-'));
try {
  const [tarResponse, checksumResponse] = await Promise.all([download(`${base}/${archive}`), download(`${base}/gh_${version}_checksums.txt`)]);
  if (!tarResponse.ok || !checksumResponse.ok) throw new Error('Could not download official GitHub CLI.');
  const tar = Buffer.from(await tarResponse.arrayBuffer());
  const line = (await checksumResponse.text()).split('\n').find(x => x.trim().endsWith(archive));
  if (!line || createHash('sha256').update(tar).digest('hex') !== line.split(/\s+/)[0]) throw new Error('GitHub CLI checksum mismatch.');
  await writeFile(join(temp, archive), tar);
  execFileSync('tar', ['-xzf', join(temp, archive), '-C', temp]);
  await mkdir('bin', { recursive: true });
  await copyFile(join(temp, `gh_${version}_linux_amd64/bin/gh`), 'bin/gh');
  await chmod('bin/gh', 0o755);
  console.log(`Verified GitHub CLI ${version} installed for deployment.`);
} finally { await rm(temp, { recursive: true, force: true }); }
