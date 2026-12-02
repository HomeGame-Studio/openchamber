import { Sandbox } from '@vercel/sandbox';
import { randomUUID } from 'node:crypto';
import { CollaborationError, digest } from './collaboration-types.mjs';

export const repositoryDirectory = repo => `/home/builder/teamforge-repositories/${digest(repo.toLowerCase())}`;
const maxArchive = 100 * 1024 * 1024;
export const unpackRepository = String.raw`
import os, pathlib, shutil, sys, tarfile, uuid
archive, target, remote = sys.argv[1:]
target = pathlib.Path(target)
if target.exists() or target.is_symlink():
    raise RuntimeError('Repository destination already exists')
stage = target.with_name(target.name + '.staging-' + str(uuid.uuid4()))
created = False
try:
    stage.mkdir()
    created = True
    with tarfile.open(archive, 'r:gz') as tar:
        count, size = 0, 0
        for member in tar:
            count += 1
            size += member.size
            if count > 100000 or size > 500 * 1024 * 1024:
                raise RuntimeError('Repository exceeds workspace import limits')
            tar.extract(member, stage, filter='data')
    import subprocess
    env = {'PATH': '/usr/local/bin:/usr/bin:/bin', 'HOME': '/home/builder', 'GIT_CONFIG_NOSYSTEM': '1', 'GIT_CONFIG_GLOBAL': '/dev/null', 'GIT_TERMINAL_PROMPT': '0'}
    def git(*args):
        return subprocess.check_output(['git', '-C', str(stage), *args], env=env, stderr=subprocess.DEVNULL).decode().strip()
    assert git('rev-parse', '--show-toplevel') == str(stage)
    assert git('remote', 'get-url', 'origin') == remote
    assert git('symbolic-ref', 'HEAD').startswith('refs/heads/') or len(git('rev-parse', 'HEAD')) == 40
    os.rename(stage, target)
except BaseException:
    if created: shutil.rmtree(stage)
    raise
finally:
    pathlib.Path(archive).unlink(missing_ok=True)
`;

export async function prepareCheckout(sandbox, repo, auth, { createSandbox = options => Sandbox.create(options), directory = repositoryDirectory(repo) } = {}) {
  const remote = `https://github.com/${repo}.git`;
  const probe = await sandbox.asUser('builder').runCommand({ cmd: 'node', args: ['-e', `const fs=require('node:fs');const p=process.argv[1];process.exit(fs.existsSync(p)||fs.lstatSync(p,{throwIfNoEntry:false})?0:1)`, directory], timeoutMs: 5000 });
  if (probe.exitCode === 0) {
    const verify = await sandbox.asUser('builder').runCommand({ cmd: 'node', args: ['-e', `
const fs=require('node:fs'),cp=require('node:child_process');const [p,remote]=process.argv.slice(1);
if(fs.lstatSync(p).isSymbolicLink()||fs.realpathSync(p)!==p)process.exit(1);
const git=args=>cp.execFileSync('git',['-C',p,...args],{encoding:'utf8',env:{PATH:process.env.PATH,HOME:'/home/builder',GIT_CONFIG_GLOBAL:'/dev/null',GIT_CONFIG_NOSYSTEM:'1'},stdio:['ignore','pipe','pipe']}).trim();
if(git(['rev-parse','--show-toplevel'])!==p||git(['remote','get-url','origin']).toLowerCase()!==remote.toLowerCase())process.exit(1);
try{git(['rev-parse','--verify','HEAD'])}catch{if(!git(['symbolic-ref','HEAD']).startsWith('refs/heads/'))process.exit(1)}
`, directory, remote], timeoutMs: 10000 });
    if (verify.exitCode !== 0) throw new CollaborationError('The saved checkout needs attention. Its files are preserved; restore its Git repository and origin before switching back.', 409);
    return directory;
  }
  let clone;
  try {
    clone = await createSandbox({ name: `tf-clone-${randomUUID()}`, persistent: false, timeout: 240000, source: { type: 'git', url: remote, ...auth, depth: 1 } });
    const packed = await clone.runCommand({ cmd: 'node', args: ['-e', `
const fs=require('node:fs'),cp=require('node:child_process');
const cwd=process.cwd(),remote=process.argv[1],name=process.argv[2];
const source=fs.existsSync(cwd+'/.git')?cwd:cwd+'/'+name;
// Discard clone transport metadata; only repository objects and a clean remote travel.
fs.writeFileSync(source+'/.git/config','[core]\\nrepositoryformatversion = 0\\nbare = false\\n[remote "origin"]\\nurl = '+remote+'\\nfetch = +refs/heads/*:refs/remotes/origin/*\\n');
for(const file of ['logs','FETCH_HEAD','ORIG_HEAD'])fs.rmSync(source+'/.git/'+file,{recursive:true,force:true});
cp.execFileSync('tar',['-czf','/tmp/repository.tgz','-C',source,'.'],{stdio:'ignore',timeout:90000});
if(fs.statSync('/tmp/repository.tgz').size>${maxArchive})throw Error('Repository archive too large');
`, remote, repo.split('/')[1]], timeoutMs: 100000 });
    if (packed.exitCode !== 0) throw new Error('Clone preparation failed');
    const archive = await clone.readFileToBuffer({ path: '/tmp/repository.tgz' });
    if (!archive?.length || archive.length > maxArchive) throw new Error('Archive unavailable or too large');
    const prepared = await sandbox.asUser('builder').runCommand({ cmd: 'mkdir', args: ['-p', '/home/builder/teamforge-repositories'], timeoutMs: 5000 });
    if (prepared.exitCode !== 0) throw new Error('Could not prepare checkout storage');
    const archivePath = `/home/builder/repository-${randomUUID()}.tgz`;
    await sandbox.asUser('builder').writeFiles([{ path: archivePath, content: archive }]);
    const extracted = await sandbox.asUser('builder').runCommand({ cmd: 'python3', args: ['-I', '-c', unpackRepository, archivePath, directory, remote], timeoutMs: 60000 });
    if (extracted.exitCode !== 0) throw new Error('Could not unpack checkout');
    return directory;
  } catch (error) {
    if (error instanceof CollaborationError) throw error;
    throw new CollaborationError('Could not prepare this repository. Your current repository and files are unchanged. Check repository access and size, then retry.', 503);
  } finally { if (clone) await clone.delete().catch(() => {}); }
}
