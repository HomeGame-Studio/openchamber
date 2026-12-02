import { CollaborationError } from './collaboration-types.mjs';

export async function configureAgentNetwork(sandbox, portal, gatewayKey) {
  const root = sandbox.asUser('root');
  const isolated = await root.runCommand('sysctl', ['-w', 'net.ipv6.conf.all.disable_ipv6=1', 'net.ipv6.conf.default.disable_ipv6=1']);
  if (isolated.exitCode !== 0) throw new CollaborationError('Could not isolate IPv6 networking.', 503);
  const verified = await root.runCommand('node', ['-e', "const fs=require('node:fs');const base='/proc/sys/net/ipv6/conf/';const names=fs.readdirSync(base);if(!names.includes('all')||!names.includes('default')||names.some(name=>fs.readFileSync(base+name+'/disable_ipv6','utf8').trim()!=='1'))process.exit(1);"]);
  if (verified.exitCode !== 0) throw new CollaborationError('IPv6 network isolation could not be verified.', 503);
  await sandbox.update({ ports: [1024], networkPolicy: agentNetworkPolicy(portal, gatewayKey) });
}

export function agentNetworkPolicy(portal, gatewayKey, { webEnabled = true } = {}) {
  const allow = {
      [new URL(portal).hostname]: [],
      'ai-gateway.vercel.sh': [{ transform: [{ headers: { 'x-api-key': gatewayKey, authorization: `Bearer ${gatewayKey}` } }] }],
      'registry.npmjs.org': [], 'models.dev': [], 'models.opencode.ai': [],
  };
  if (webEnabled) allow['*'] = [];
  return { allow,
    subnets: { deny: [
      '0.0.0.0/8', '10.0.0.0/8', '100.64.0.0/10', '127.0.0.0/8', '169.254.0.0/16',
      '172.16.0.0/12', '192.168.0.0/16', '224.0.0.0/4', '240.0.0.0/4',
    ] },
  };
}
