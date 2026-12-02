import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { artifactToolsInstaller, ARTIFACT_PYTHON, ARTIFACT_TOOLS_VERSION, provisionArtifactTools } from '../lib/artifact-tools.mjs';

test('provisioning uses root only for the fixed isolated installer and returns the builder executable', async () => {
  const sandbox = { asUser(user) {
    assert.equal(user, 'root');
    return { async runCommand(command) {
      assert.equal(command.cmd, 'python3');
      assert.deepEqual(command.args.slice(0, 2), ['-I', '-c']);
      assert.equal(command.cwd, '/');
      const config = JSON.parse(command.args[3]);
      assert.equal(config.python, ARTIFACT_PYTHON);
      assert.equal(config.base, '/opt/teamforge/artifact-tools');
      assert.equal(config.version, ARTIFACT_TOOLS_VERSION);
      return { exitCode: 0 };
    } };
  } };
  assert.deepEqual(await provisionArtifactTools(sandbox), { version: ARTIFACT_TOOLS_VERSION, python: ARTIFACT_PYTHON });
});

test('failed SDK calls and installer exits expose an actionable error without SDK details', async () => {
  for (const rejected of [true, false]) {
    const sandbox = { asUser() { return { async runCommand() {
      if (rejected) throw new Error('fixture-sensitive-SDK-detail');
      return { exitCode: 1 };
    } }; } };
    await assert.rejects(provisionArtifactTools(sandbox), error => {
      assert.equal(error.status, 503);
      assert.match(error.message, /Reopen the workspace/);
      assert.ok(!error.message.includes('fixture-sensitive-SDK-detail'));
      return true;
    });
  }
});

for (const scenario of ['success', 'advertised-alias', 'pip-failure', 'builder-failure', 'interrupted', 'unmanaged', 'alias-conflict', 'unsafe-directory']) {
  test(`installer filesystem contract: ${scenario}`, () => {
    const output = execFileSync('python3', ['-I', fileURLToPath(new URL('./artifact-tools-installer.py', import.meta.url)), scenario], {
      input: artifactToolsInstaller, encoding: 'utf8', timeout: 10000,
    });
    assert.deepEqual(JSON.parse(output), { scenario, passed: true });
  });
}

test('installed tools round-trip all advertised artifact formats', { skip: !process.env.TEAMFORGE_ARTIFACT_PYTHON }, () => {
  const output = execFileSync(process.env.TEAMFORGE_ARTIFACT_PYTHON, ['-I', fileURLToPath(new URL('./artifact-tools-roundtrip.py', import.meta.url))], { encoding: 'utf8', timeout: 30000 });
  assert.deepEqual(JSON.parse(output).formats, ['pptx', 'docx', 'xlsx', 'pdf', 'png', 'jpeg', 'webp', 'gif', 'tiff', 'bmp', 'ico', 'svg', 'csv', 'txt', 'json', 'html', 'zip']);
});
