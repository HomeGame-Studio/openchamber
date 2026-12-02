import { createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { CollaborationError } from './collaboration-types.mjs';

export const ARTIFACT_PYTHON = '/opt/teamforge/artifact-tools/teamforge-python';
const base = '/opt/teamforge/artifact-tools';
const requirements = await readFile(new URL('./artifact-tools.lock', import.meta.url), 'utf8');
const versions = Object.fromEntries([...requirements.matchAll(/^([\w-]+)==([^\s]+) /gm)].map(match => [match[1], match[2]]));
const verify = `import importlib.metadata as m, json\nimport pptx, docx, openpyxl, reportlab, PIL.Image, lxml.etree\nfor name, version in json.loads(${JSON.stringify(JSON.stringify(versions))}).items():\n    assert m.version(name) == version, name\n`;

// Only this fixed installer runs as root. Agent scripts use the published Python as builder.
export const artifactToolsInstaller = String.raw`
import fcntl, json, os, pathlib, platform, shutil, stat, subprocess, sys, time, uuid

def trusted(path):
    info = path.lstat()
    if not stat.S_ISDIR(info.st_mode) or info.st_uid != os.getuid() or info.st_mode & 0o022:
        raise RuntimeError('Artifact directory must be owned by its installer and not writable by other users')

def directory(path):
    if not path.exists() and not path.is_symlink():
        path.mkdir(mode=0o755)
    trusted(path)

def managed_executable(path, expected, wrapper):
    if path.is_symlink():
        if os.readlink(path) != str(expected):
            raise RuntimeError('Refusing to replace an unrelated executable')
    elif path.exists():
        info = path.lstat()
        if not stat.S_ISREG(info.st_mode) or info.st_uid != os.getuid() or info.st_mode & 0o022 or path.read_text() != wrapper:
            raise RuntimeError('Refusing to replace an existing file')

def provision(config):
    base, alias = pathlib.Path(config['base']), pathlib.Path(config['python'])
    trusted(base.parent)
    directory(base)
    trusted(alias.parent)
    lock = os.open(base / '.install.lock', os.O_CREAT | os.O_RDWR | os.O_NOFOLLOW, 0o600)
    try:
        lock_info = os.fstat(lock)
        if lock_info.st_uid != os.getuid() or lock_info.st_mode & 0o077:
            raise RuntimeError('Unsafe artifact install lock')
        deadline = time.monotonic() + 150
        while True:
            try:
                fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
                break
            except BlockingIOError:
                if time.monotonic() >= deadline:
                    raise RuntimeError('Another artifact installation is still running')
                time.sleep(0.1)
        releases = base / 'releases'
        directory(releases)
        release = releases / config['version']
        current = base / 'current'
        wrapper = '#!/bin/sh\nexec "' + str(current / 'bin/python') + '" "$@"\n'
        managed_executable(alias, current / 'bin/python', wrapper)
        if current.is_symlink():
            if pathlib.Path(os.readlink(current)).parent != releases:
                raise RuntimeError('Unmanaged artifact release pointer')
        elif current.exists():
            raise RuntimeError('Refusing to replace an existing current directory')
        env = {'PATH':'/usr/local/bin:/usr/bin:/bin:/usr/sbin:/sbin', 'HOME':'/root', 'LANG':'C.UTF-8', 'PIP_CONFIG_FILE':'/dev/null'}
        def run(args, home='/root'):
            subprocess.run(args, check=True, cwd='/', env={**env, 'HOME':home}, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL, timeout=180)
        ready = release / '.ready'
        installing = release / '.installing'
        if release.exists() or release.is_symlink():
            trusted(release)
            if not ready.exists():
                if not installing.is_file() or installing.read_text() != config['version']:
                    raise RuntimeError('Refusing to overwrite an unmanaged release directory')
                if current.is_symlink() and os.readlink(current) == str(release):
                    raise RuntimeError('Current release is incomplete; preserve it for recovery')
                shutil.rmtree(release)
        created = not release.exists()
        try:
            if created:
                release.mkdir(mode=0o755)
                installing.write_text(config['version'])
                run(['python3', '-I', '-m', 'venv', '--copies', str(release)])
                lockfile = release / 'requirements.lock'
                lockfile.write_text(config['requirements'])
                run([str(release / 'bin/python'), '-I', '-m', 'pip', '--isolated', '--disable-pip-version-check', 'install', '--no-input', '--no-cache-dir', '--require-virtualenv', '--only-binary=:all:', '--require-hashes', '--index-url', 'https://pypi.org/simple', '--timeout', '30', '--retries', '1', '-r', str(lockfile)])
            elif ready.read_text() != config['version']:
                raise RuntimeError('Artifact release marker mismatch')
            run(['runuser', '-u', 'builder', '--', str(release / 'bin/python'), '-I', '-c', config['verify']], '/home/builder')
            if created:
                ready.write_text(config['version'])
                installing.unlink()
            if alias.is_symlink() or not alias.exists():
                executable = base / ('.python-' + uuid.uuid4().hex)
                try:
                    executable.write_text(wrapper)
                    executable.chmod(0o755)
                    os.replace(executable, alias)
                finally:
                    executable.unlink(missing_ok=True)
            if not current.is_symlink() or os.readlink(current) != str(release):
                temporary = base / ('.current-' + uuid.uuid4().hex)
                try:
                    temporary.symlink_to(release)
                    os.replace(temporary, current)
                finally:
                    temporary.unlink(missing_ok=True)
        except BaseException:
            if created and not ready.exists():
                shutil.rmtree(release)
            raise
    finally:
        os.close(lock)

if __name__ == '__main__':
    try:
        if os.getuid() != 0 or platform.system() != 'Linux' or platform.machine() != 'x86_64' or not (3, 11) <= sys.version_info[:2] <= (3, 14):
            raise RuntimeError('Requires root and Linux x86_64 Python 3.11-3.14')
        os.umask(0o022)
        directory(pathlib.Path('/opt'))
        directory(pathlib.Path('/opt/teamforge'))
        provision(json.loads(sys.argv[1]))
    except Exception:
        print('Artifact tools could not be provisioned. Check Python venv support and HTTPS access to PyPI. Existing releases and workspace files were preserved.', file=sys.stderr)
        sys.exit(1)
`;

export const ARTIFACT_TOOLS_VERSION = createHash('sha256').update(requirements).update(verify).update(artifactToolsInstaller).digest('hex');

export async function provisionArtifactTools(sandbox) {
  const config = { base, python: ARTIFACT_PYTHON, version: ARTIFACT_TOOLS_VERSION, requirements, verify };
  try {
    const result = await sandbox.asUser('root').runCommand({
      cmd: 'python3', args: ['-I', '-c', artifactToolsInstaller, JSON.stringify(config)], cwd: '/', timeoutMs: 240000,
    });
    if (result.exitCode === 0) return { version: ARTIFACT_TOOLS_VERSION, python: ARTIFACT_PYTHON };
  } catch { /* SDK errors can contain credentials; expose only the actionable message below. */ }
  throw new CollaborationError('Document tools could not be installed. Reopen the workspace to retry. The owner should check Linux x86_64 Python 3.11–3.14 with venv, root-owned toolkit paths, and HTTPS access to pypi.org and files.pythonhosted.org.', 503);
}
