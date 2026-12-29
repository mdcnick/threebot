import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createServer } from 'node:http';
import { once } from 'node:events';
import { createMachineRoutes } from './routes/machines.mts';
import { createEventStream } from './routes/events.mts';
import { linkedThreadUrl, createThreadLinkResolver } from './thread-link.mts';
const links=[{environmentId:'mac',urls:['https://mac.example.test'],status:'reachable'}];
test('remote child links use the exact linked machine and encode their real thread ID',()=>{
 assert.equal(linkedThreadUrl(links,{environmentId:'mac',threadId:'mcp:launch:child'}),'https://mac.example.test/mac/mcp%3Alaunch%3Achild');
 const delegated='thread:delegated-task:command%3Amcp%3Aparent%3Adelegate-task%3Achild';
 assert.equal(linkedThreadUrl(links,{environmentId:'mac',threadId:delegated}),`https://mac.example.test/mac/${encodeURIComponent(delegated)}`);
});
test('unlinked, expired, malformed and credential-bearing destinations are refused',()=>{
 assert.throws(()=>linkedThreadUrl(links,{environmentId:'elsewhere',threadId:'child'}));
 assert.throws(()=>linkedThreadUrl([{...links[0],status:'expired'}],{environmentId:'mac',threadId:'child'}));
 for(const url of ['javascript:alert(1)','file:///etc/passwd','https://token:secret@example.com'])assert.throws(()=>linkedThreadUrl([{...links[0],urls:[url]}],{environmentId:'mac',threadId:'child'}));
 assert.throws(()=>linkedThreadUrl(links,{environmentId:'mac',threadId:'../../outside'}));
});
test('public link metadata is shared between concurrent requests and cached without exposing the CLI output',async()=>{
 let calls=0;
 const resolve=createThreadLinkResolver({cli:'test-t3',exec:async(command,args,options)=>{calls++;assert.equal(command,'test-t3');assert.deepEqual(args,['environment','list','--json']);assert.equal(options.windowsHide,true);return{stdout:JSON.stringify(links)}}});
 const results=await Promise.all([resolve({environmentId:'mac',threadId:'one'}),resolve({environmentId:'mac',threadId:'two'})]);
 assert.equal(calls,1);assert.deepEqual(results,['https://mac.example.test/mac/one','https://mac.example.test/mac/two']);
 assert.equal(await resolve({environmentId:'mac',threadId:'three'}),'https://mac.example.test/mac/three');assert.equal(calls,1);
});

test('the Work handoff opens the machine’s T3 thread even when it can open in Threebot', async () => {
 const routes = createMachineRoutes({
  machines: { list: async () => ({ machines: [], linksSupported: true }), pair: async () => ({ baseUrl: '' }), unpair: async () => {} },
  machineFor: async () => { throw new Error('Unexpected machine read'); },
  readLinkedThread: async () => null, t3McpCall: async () => null, resolveEnvironment: async () => ({ baseUrl: 'https://mac.example.test', token: 'fixture' }),
  resolveThreadLink: async (ref) => linkedThreadUrl(links, ref), events: createEventStream(),
  send: () => {}, readBody: async () => null, requireJson: () => {},
 });
 const server = createServer((req, res) => void routes.handle(req, res, new URL(req.url ?? '/', 'http://localhost')));
 server.listen(0, '127.0.0.1');
 await once(server, 'listening');
 try {
  const address = server.address();
  assert.ok(address && typeof address !== 'string');
  const route = `http://127.0.0.1:${address.port}/api/thread-link?environmentId=mac&threadId=child`;
  const local = await fetch(route, { redirect: 'manual' });
  assert.equal(local.headers.get('location'), '/?environment=mac&thread=child');
  const handoff = await fetch(`${route}&handoff=t3`, { redirect: 'manual' });
  assert.equal(handoff.headers.get('location'), 'https://mac.example.test/mac/child');
 } finally { await new Promise<void>((resolve) => server.close(() => resolve())); }
});
