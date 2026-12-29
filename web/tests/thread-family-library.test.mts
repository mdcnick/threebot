import assert from 'node:assert/strict';
import { test } from 'node:test';
import { buildOnce, entryChunk } from './support.mts';
import { fileURLToPath } from "node:url";

import { en } from '../../shared/i18n/en.mts';

const family = fileURLToPath(new URL('../src/lib/threadFamily.ts', import.meta.url));
const library = fileURLToPath(new URL('../src/lib/library.ts', import.meta.url));
const bundle = await buildOnce({ configFile: false, logLevel: 'silent', plugins: [{
  name: 'family-library-test',
  resolveId: id => id.endsWith('virtual:family-library-test') ? '\0family-library-test' : undefined,
  load: id => id === '\0family-library-test' ? `export * from ${JSON.stringify(family)}; export * from ${JSON.stringify(library)};` : undefined,
}], build: { ssr: 'virtual:family-library-test', write: false }, ssr: { noExternal: true } });
const entry = entryChunk(bundle);
assert.ok(entry);
const { variantShape, threadIdentity, localAncestors, subagentTarget, subagentDisplayStatus, agentStatus, supplementSubagents, threadLink, conversationLibrary, HISTORY_LIMIT, isHistoryStatus, effectiveSubagentRecord, effectiveSubagentStatus, subagentTaskKey, subagentStatusKey, orderSubagentEntries } = await import(`data:text/javascript;base64,${Buffer.from(entry.code).toString('base64')}`);
const statusLabel = (status) => en[subagentStatusKey(status)];
const bot = { mainThreadId: 'root', name: 'App', shape: 'star', color: 'purple' };
const threads = {
  root: { id: 'root', title: 'App', lineage: { parentThreadId: null } },
  child: { id: 'child', title: 'Implement UI', lineage: { parentThreadId: 'root' } },
  nested: { id: 'nested', title: 'Check navigation', lineage: { parentThreadId: 'child' } },
};

test('children and nested subagents keep their Bot colour and change shape at each generation', () => {
  const root = threadIdentity(bot, 'root', threads);
  const child = threadIdentity(bot, 'child', threads);
  const nested = threadIdentity(bot, 'nested', threads);
  assert.equal(child.color, root.color);
  assert.equal(nested.color, root.color);
  assert.notEqual(child.shape, 'gem', 'star renders as gem, so its child must not');
  assert.notEqual(nested.shape, child.shape);
  assert.equal(child.name, 'Implement UI');
  assert.deepEqual(threadIdentity(bot, 'child', { nested: threads.nested, child: threads.child, root: threads.root }), child);
  assert.deepEqual(localAncestors('nested', threads).map(t => t.id), ['root', 'child']);
});

test('all canonical and aliased parent shapes get a different deterministic child', () => {
  for (const shape of ['blob','pebble','bean','egg','squircle','tablet','capsule','cylinder','hex','gem','crystal','wedge','shield','dome','arch','cloud','teardrop','leaf']) {
    for (const id of ['a','b','long-thread-id']) { assert.notEqual(variantShape(shape,id),shape); assert.equal(variantShape(shape,id),variantShape(shape,id)); }
  }
  assert.notEqual(variantShape('sphere','a'),'blob');
  assert.notEqual(variantShape('hexagon','a'),'hex');
});

test('remote delegates with no local child use their exact environment and thread', () => {
  const target = subagentTarget({ childThreadId: null, remoteChild: { threadId: 'mcp:launch:child', environmentId: 'mac', label: 'Air M5' } });
  assert.deepEqual(target, { kind:'remote', threadId:'mcp:launch:child', environmentId:'mac', label:'Air M5' });
  assert.equal(threadLink(target),'/api/thread-link?environmentId=mac&threadId=mcp%3Alaunch%3Achild');
  assert.deepEqual(subagentTarget({ childThreadId:'child' }), {kind:'local',threadId:'child'});
  assert.equal(subagentTarget({ childThreadId:null }),null);
  assert.equal(subagentTarget({ remoteChild:{ environmentId:42,threadId:'child' } }),null);
});

test('cancelled, stopped, failed and queued work are never labelled Done', () => {
  assert.equal(statusLabel('completed'),'Done');
  for (const status of ['cancelled','interrupted','failed','queued','waiting']) assert.notEqual(statusLabel(status),'Done');
});

test('parked idle subagents display as waiting while non-parked idle and other statuses stay unchanged', () => {
  assert.equal(subagentDisplayStatus('idle', true), 'waiting');
  assert.equal(statusLabel(subagentDisplayStatus('idle', true)), 'Waiting');
  assert.equal(subagentDisplayStatus('idle', false), 'idle');
  assert.equal(subagentDisplayStatus('idle', undefined), 'idle');
  assert.equal(statusLabel(subagentDisplayStatus('idle')), 'Idle');
  for (const status of ['running', 'waiting', 'completed', 'failed', 'cancelled']) {
    assert.equal(subagentDisplayStatus(status, true), status);
  }
  const [parkedItem, plainItem] = supplementSubagents([], [
    { id: 'worker-parked', status: 'idle', parked: true, title: 'Swarm worker', updatedAt: '2026-10-30T10:00:00Z' },
    { id: 'worker-idle', status: 'idle', title: 'Idle worker', updatedAt: '2026-10-30T10:00:00Z' },
  ], 'root');
  assert.equal(parkedItem.status, 'idle');
  assert.equal(parkedItem.parked, true);
  assert.equal(plainItem.status, 'idle');
  assert.equal(plainItem.parked, undefined);
});

test('settlement, native child completion and newer subagent events resolve truthfully', () => {
  const child = { status: 'idle', settledOverride: null, settledAt: null, pendingRuntimeRequest: null, updatedAt: '2026-10-30T10:00:00Z' };
  assert.equal(agentStatus({ thread: child, fallback: 'completed' }), 'completed', 'native child shells have no run status');
  assert.equal(agentStatus({ thread: { ...child, settledOverride: 'settled', settledAt: '2026-10-30T10:00:00Z' } }), 'completed');
  assert.equal(agentStatus({ thread: { ...child, settledOverride: 'active', settledAt: '2026-10-30T09:00:00Z' } }), 'idle');
  for (const status of ['running', 'waiting', 'failed', 'cancelled', 'interrupted']) {
    assert.equal(agentStatus({ thread: { ...child, status, settledOverride: 'settled' } }), status);
  }
  assert.equal(agentStatus({ thread: { ...child, pendingRuntimeRequest: { id: 'input' }, settledOverride: 'settled' } }), 'waiting');
  assert.equal(agentStatus({ thread: { ...child, activityRunStatus: 'running', settledOverride: 'settled' } }), 'running');
  assert.equal(agentStatus({ thread: { ...child, status: 'running' }, fallback: 'completed', updatedAt: '2026-10-30T11:00:00Z' }), 'completed');
  const reused = { status: 'idle', settledAt: '2026-10-30T10:00:00Z', pendingRuntimeRequest: null, updatedAt: '2026-10-30T12:00:00Z' };
  assert.equal(agentStatus({ thread: reused, fallback: 'running', updatedAt: '2026-10-30T11:00:00Z' }), 'running', 'a settled child that is sent new work runs again');
  assert.equal(agentStatus({ thread: reused, fallback: 'running', updatedAt: '2026-10-30T09:00:00Z' }), 'completed', 'a record older than the settle stays done');
  assert.equal(agentStatus({ thread: reused, fallback: 'completed', updatedAt: '2026-10-30T11:00:00Z' }), 'completed');
  assert.equal(statusLabel('pending'), 'Working');
  assert.equal(statusLabel('unexpected'), 'Unknown');
});

test('lineage cycle cannot hang rendering', () => {
  const cycle = { ...threads, root:{...threads.root,lineage:{parentThreadId:'nested'}} };
  assert.deepEqual(localAncestors('nested',cycle).map(t=>t.id),['root','child']);
});

test('Library collects actual chat links, images and files, and excludes tool output', () => {
  const at = '2026-10-30T00:00:00Z';
  const entries = conversationLibrary([
    {type:'assistant_message',text:'Read [the result](https://example.com/result). Also https://example.com/result',updatedAt:at},
    {type:'user_message',text:'',updatedAt:at,attachments:[{id:'image',name:'screen.png',mimeType:'image/png'},{id:'report',name:'report.pdf',mimeType:'application/pdf'}]},
    {type:'command_execution',text:'https://private.example/token',updatedAt:at},
  ]);
  assert.equal(entries.length,3);
  assert.deepEqual(entries.map(e=>e.kind),['link','media','file']);
  assert.equal(entries[0].href,'https://example.com/result');
  assert.deepEqual(entries[1].resource,{_tag:'attachment',attachmentId:'image'});
  assert.equal(entries[2].title,'report.pdf');
});

test('history is exactly completed, interrupted, cancelled and rolled back', () => {
  assert.equal(HISTORY_LIMIT, 3);
  for (const status of ['completed', 'interrupted', 'cancelled', 'rolled_back']) assert.equal(isHistoryStatus(status), true, status);
  for (const status of ['pending', 'preparing', 'queued', 'starting', 'running', 'waiting', 'failed', 'idle', 'unknown', 'some-future-status']) {
    assert.equal(isHistoryStatus(status), false, `${status} must stay in the always-visible group`);
  }
});

test('effective record merges only updates at least as new as the item, and clears parked like the row did', () => {
  const item = { id: 'row', subagentId: 'task', status: 'running', parked: true, title: 'Old', updatedAt: '2026-01-02T00:00:00Z' };
  const older = { id: 'task', status: 'completed', title: 'Stale', updatedAt: '2026-01-01T00:00:00Z' };
  assert.equal(effectiveSubagentRecord(item, older), item, 'an older update never replaces the item');
  const sameTime = { id: 'task', status: 'waiting', title: 'Same moment', updatedAt: '2026-01-02T00:00:00Z' };
  const merged = effectiveSubagentRecord(item, sameTime);
  assert.equal(merged.title, 'Same moment', 'updatedAt equality still applies the update');
  assert.equal(merged.status, 'waiting');
  assert.equal(merged.parked, false, 'a newer update without parked is not parked');
  assert.equal(merged.id, 'task');
  const parkedNewer = effectiveSubagentRecord(item, { ...sameTime, status: 'idle', parked: true, updatedAt: '2026-01-03T00:00:00Z' });
  assert.equal(parkedNewer.parked, true);
  assert.equal(effectiveSubagentRecord(item, undefined), item);
  assert.equal(effectiveSubagentRecord(item, null), item);
});

test('task key is scoped by parent and stable between a real row and its supplemented record', () => {
  assert.equal(subagentTaskKey('root', { id: 'row-1', subagentId: 'task-1' }), 'root:task-1');
  assert.equal(subagentTaskKey('root', { id: 'subagent-record:task-1', subagentId: 'task-1' }), 'root:task-1');
  assert.equal(subagentTaskKey('root', { id: 'row-2' }), 'root:row-2');
  assert.equal(subagentTaskKey('root', { id: 'row-3', subagentId: '' }), 'root:row-3');
  assert.notEqual(subagentTaskKey('root', { id: 'r', subagentId: 'task-1' }), subagentTaskKey('other', { id: 'r', subagentId: 'task-1' }));
});

test('effective status and target follow the merged record, not the stale item', () => {
  const item = { id: 'row', subagentId: 'task', status: 'running', childThreadId: 'stale-child', updatedAt: '2026-01-01T00:00:00Z' };
  const update = { id: 'task', status: 'completed', childThreadId: null, remoteChild: { environmentId: 'mac', threadId: 'remote-1', label: 'Air' }, updatedAt: '2026-01-02T00:00:00Z', completedAt: '2026-01-02T01:00:00Z' };
  const agent = effectiveSubagentRecord(item, update);
  assert.deepEqual(subagentTarget(agent), { kind: 'remote', threadId: 'remote-1', environmentId: 'mac', label: 'Air' });
  const shell = { status: 'idle', settledOverride: 'settled', settledAt: '2026-01-02T00:00:00Z', pendingRuntimeRequest: null, updatedAt: '2026-01-01T00:00:00Z' };
  assert.equal(effectiveSubagentStatus(agent, shell), 'completed');
  assert.equal(effectiveSubagentStatus(agent, undefined), 'completed', 'without a local shell the merged status stands');
  const staleAgent = effectiveSubagentRecord(item, { ...update, updatedAt: '2025-12-31T00:00:00Z' });
  assert.deepEqual(subagentTarget(staleAgent), { kind: 'local', threadId: 'stale-child' }, 'dedupe against the stale item would claim the wrong descendant');
  assert.equal(effectiveSubagentStatus(undefined, shell), 'completed', 'a descendant with no effective claimant resolves from its own settled shell');
});

test('ordering partitions history, keeps actives by start, and history most-recent-first without mutating input', () => {
  const entry = (key, status, extra = {}) => ({ key, status, startedAt: null, completedAt: null, updatedAt: null, ...extra });
  const entries = [
    entry('root:late-start', 'running', { startedAt: '2026-01-05T00:00:00Z', updatedAt: '2026-01-09T00:00:00Z' }),
    entry('root:early-start', 'running', { startedAt: '2026-01-01T00:00:00Z', updatedAt: '2026-01-02T00:00:00Z' }),
    entry('root:no-start', 'waiting', { updatedAt: '2026-01-03T00:00:00Z' }),
    entry('root:failed', 'failed', { startedAt: '2026-01-04T00:00:00Z' }),
    entry('root:parked-idle', 'idle', { startedAt: '2026-01-06T00:00:00Z' }),
    entry('root:future', 'some-future-status', { startedAt: '2026-01-07T00:00:00Z' }),
    entry('root:h-invalid-completed', 'cancelled', { completedAt: 'not-a-date', updatedAt: '2026-01-09T00:00:00Z' }),
    entry('root:h-newest', 'completed', { completedAt: '2026-01-08T00:00:00Z', updatedAt: '2026-01-01T00:00:00Z' }),
    entry('root:h-middle', 'interrupted', { completedAt: '2026-01-05T00:00:00Z', updatedAt: '2026-01-20T00:00:00Z' }),
    entry('root:h-tie-b', 'rolled_back', { completedAt: '2026-01-05T00:00:00Z', updatedAt: '2026-01-20T00:00:00Z' }),
  ];
  const before = entries.map(e => e.key);
  const { active, history } = orderSubagentEntries(entries);
  assert.deepEqual(active.map(e => e.key), [
    'root:early-start',
    'root:failed',
    'root:late-start',
    'root:parked-idle',
    'root:future',
    'root:no-start',
  ], 'actives by startedAt, then ordinal and identity key; never by updatedAt, so failed/idle/unknown stay visible without progress reordering');
  assert.deepEqual(history.map(e => e.key), [
    'root:h-newest',
    'root:h-middle',
    'root:h-tie-b',
    'root:h-invalid-completed',
  ], 'history by completedAt desc, then updatedAt desc, then identity key; invalid completedAt last');
  assert.deepEqual(entries.map(e => e.key), before, 'store arrays are never mutated');
});

test('active ties fall back to ordinal then identity key', () => {
  const { active } = orderSubagentEntries([
    { key: 'p:b', status: 'running', startedAt: '2026-01-01T00:00:00Z', ordinal: 2 },
    { key: 'p:a', status: 'running', startedAt: '2026-01-01T00:00:00Z', ordinal: 2 },
    { key: 'p:c', status: 'running', startedAt: '2026-01-01T00:00:00Z', ordinal: 1 },
    { key: 'p:z-no-time', status: 'queued', startedAt: null, updatedAt: null },
  ]);
  assert.deepEqual(active.map(e => e.key), ['p:c', 'p:a', 'p:b', 'p:z-no-time']);
});

test('active entries without startedAt keep their order when only updatedAt progresses (ARGUS-04)', () => {
  const a = { key: 'root:a-no-start', status: 'pending', startedAt: null, completedAt: null, updatedAt: '2026-01-02T00:00:00Z' };
  const b = { key: 'root:b-no-start', status: 'preparing', startedAt: 'not-a-date', completedAt: null, updatedAt: '2026-01-03T00:00:00Z' };
  assert.deepEqual(orderSubagentEntries([a, b]).active.map(e => e.key), ['root:a-no-start', 'root:b-no-start']);
  const progressed = { ...a, updatedAt: '2026-01-09T00:00:00Z' };
  assert.deepEqual(orderSubagentEntries([progressed, b]).active.map(e => e.key), ['root:a-no-start', 'root:b-no-start'], 'a progress-only update must not reorder active rows');
  const withOrdinal = [
    { key: 'root:z-ordinal-2', status: 'queued', startedAt: null, updatedAt: '2026-01-01T00:00:00Z', ordinal: 2 },
    { key: 'root:y-ordinal-1', status: 'queued', startedAt: null, updatedAt: '2026-01-08T00:00:00Z', ordinal: 1 },
  ];
  assert.deepEqual(orderSubagentEntries(withOrdinal).active.map(e => e.key), ['root:y-ordinal-1', 'root:z-ordinal-2'], 'without startedAt, ordinal beats a newer updatedAt');
});

test('status keys map every status to its English catalog label', () => {
  assert.equal(subagentStatusKey('completed'), 'common.done');
  assert.equal(subagentStatusKey('failed'), 'common.failed');
  assert.equal(subagentStatusKey('cancelled'), 'common.cancelled');
  assert.equal(subagentStatusKey('interrupted'), 'common.stopped');
  assert.equal(subagentStatusKey('waiting'), 'common.waiting');
  assert.equal(subagentStatusKey('idle'), 'common.idle');
  for (const status of ['pending', 'preparing', 'queued', 'starting', 'running']) assert.equal(subagentStatusKey(status), 'common.working', status);
  assert.equal(subagentStatusKey('rolled_back'), 'threadFamily.statusRolledBack');
  assert.equal(subagentStatusKey('whatever-next'), 'threadFamily.statusUnknown');
});

 test('Library removes Markdown wrappers from bold and linked URLs', () => {
   const entries = conversationLibrary([{type:'assistant_message',text:'**https://example.com** and [Repo](https://github.com/example/repo)**',updatedAt:'2026-10-30'}]);
   assert.deepEqual(entries.map(e=>e.href),['https://example.com','https://github.com/example/repo']);
 });
