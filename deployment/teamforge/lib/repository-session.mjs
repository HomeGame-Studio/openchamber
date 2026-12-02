import { CollaborationError } from './collaboration-types.mjs';

// Runs through OpenChamber's supported API, including its folder-trust gate.
// Root is needed only for the local maintenance credential, never repository execution.
export const repositorySessionScript = String.raw`
const fs=require('node:fs');
const input=JSON.parse(process.argv[1]);
const api=async(path,body)=>{
 const r=await fetch('http://127.0.0.1:3000'+path,{method:body?'POST':'GET',headers:{'content-type':'application/json'},body:body?JSON.stringify(body):undefined,signal:AbortSignal.timeout(15000)});
 if(!r.ok)throw Error(r.status===403?'trust':'native');
 return r.status===204?null:r.json();
};
const pause=async(value)=>{
 const {secret}=JSON.parse(fs.readFileSync('/root/teamforge/config.json','utf8'));
 const r=await fetch('http://127.0.0.1:1024/__teamforge/maintenance?paused='+value,{method:'POST',headers:{authorization:'Bearer '+secret},signal:AbortSignal.timeout(10000)});
 if(!r.ok)throw Error('busy');
};
(async()=>{
 if(input.action==='unpause'){await pause('0');console.log('{}');return;}
 await pause('1');
 const active=await api('/api/session/active');
 if(Object.keys(active.data||active).length)throw Error('busy');
 if(input.action==='inspect'){
  for(const directory of new Set([input.directory,input.destination])){
   const trust=await api('/api/opencode/trust?directory='+encodeURIComponent(directory));
   if(!trust.trusted){
    if(input.trustApprovals?.[directory] && input.trustApprovals[directory]===trust.fingerprint)await api('/api/opencode/trust',{directory,fingerprint:trust.fingerprint});
    else{console.log(JSON.stringify({error:'trust',directory,fingerprint:trust.fingerprint}));process.exitCode=1;return;}
   }
  }
  const sessions=[]; let cursor;
  do{const page=await api('/api/session?limit=100'+(cursor?'&cursor='+encodeURIComponent(cursor):''));sessions.push(...page.data);const next=page.cursor?.next;if(next&&next===cursor)throw Error('pagination');cursor=next;}while(cursor);
  if(sessions.some(s=>!s.parentID && s.metadata?.teamforgeChannel && s.location?.directory!==input.directory && (!input.recover || s.location?.directory!==input.destination)))throw Error('changed');
  const moving=sessions.filter(s=>s.location?.directory===input.directory);
  console.log(JSON.stringify({sessions:moving.map(s=>({id:s.id,parentID:s.parentID}))}));return;
 }
 for(const session of input.sessions){
  const row=await api('/api/session/'+session.id);const current=(row.data||row).location?.directory;
  if(current===input.directory){await api('/api/projects/session-directory',{sessionId:session.id,directory:input.directory});continue;}
  if(current!==input.previous)throw Error('changed');
  await api('/api/session/'+session.id+'/move',{directory:input.directory});
  let moved=false;
  for(let n=0;n<60;n++){await new Promise(r=>setTimeout(r,500));const state=await api('/api/session/'+session.id);if((state.data||state).location?.directory===input.directory){moved=true;break;}}
  if(!moved)throw Error('pending');
  await api('/api/projects/session-directory',{sessionId:session.id,directory:input.directory});
 }
 for(const session of input.sessions){const row=await api('/api/session/'+session.id);if((row.data||row).location?.directory!==input.directory)throw Error('pending');}
 console.log('{}');
})().catch(e=>{console.log(JSON.stringify({error:['busy','trust','changed','pending'].includes(e.message)?e.message:'native'}));process.exitCode=1;});
`;
export const repositoryContextScript = String.raw`
const fs=require('node:fs');const input=JSON.parse(process.argv[1]);
 const file='/home/builder/TEAMFORGE_CONTEXT.md';
 const previous=fs.readFileSync(file,'utf8');const marker='\n## Teamforge connected tools\n';
 const tools=previous.includes(marker)?marker+previous.split(marker).slice(1).join(marker):'';
 fs.writeFileSync(file,'# Channel '+input.name+'\n\n'+input.context+'\n\nWork in '+input.directory+'. Connected GitHub repository: '+input.repo+'. This repository and conversation are shared with channel members. Earlier repository files are retained in their original folders. Do not push or deploy without an explicit request.\n'+tools);
`;
export async function repositorySession(sandbox, input) {
  const result = await sandbox.asUser('root').runCommand({ cmd: 'node', args: ['-e', repositorySessionScript, JSON.stringify(input)], timeoutMs: 180000 });
  let value;
  try { value = JSON.parse((await result.stdout()).trim()); } catch { value = {}; }
  if (result.exitCode !== 0) {
    const messages = {
      busy: 'An agent or workspace request is active. Wait for it to finish, then save the repository again.',
      trust: 'This repository has executable OpenCode configuration that needs folder approval. Your files are preserved.',
      changed: 'A conversation moved while the repository was switching. Reopen the channel to recover.',
      pending: 'The repository switch is still finishing. Reopen the channel to resume it.',
    };
    if (value.error === 'trust' && value.fingerprint) {
      const error = new CollaborationError(messages.trust, 409);
      error.code = 'repository_trust_required'; error.fingerprint = value.fingerprint; error.directory = value.directory; throw error;
    }
    throw new CollaborationError(messages[value.error] || 'The workspace could not finish switching repositories. Your files and conversation are preserved; retry shortly.', 409);
  }
  if (input.action === 'move') {
    const updated = await sandbox.asUser('builder').runCommand({ cmd: 'node', args: ['-e', repositoryContextScript, JSON.stringify(input)], timeoutMs: 10000 });
    if (updated.exitCode !== 0) throw new CollaborationError('Repository context could not be saved. Reopen the channel to resume.', 409);
  }
  return value;
}
