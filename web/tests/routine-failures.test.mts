// Consecutive observed failures: the gateway's count, the store's local-only reads, and the recovery
// card in a routine's detail. Driven through a real Vite build in happy-dom, like the routines tests.
import assert from 'node:assert/strict';
import { test, after, beforeEach, afterEach } from 'node:test';
import { mkdtemp, writeFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { MessageChannel } from 'node:worker_threads';
import { Window } from 'happy-dom';
import { buildOnce, domWindow, entryChunk } from './support.mts';
const channels = []; globalThis.MessageChannel = class extends MessageChannel { constructor() { super(); channels.push(this); } };
const window = domWindow(new Window({ url: 'http://failures.test' }));
for (const key of ['window','document','navigator','HTMLElement','Element','Node','Event','MouseEvent','localStorage','requestAnimationFrame','cancelAnimationFrame','IntersectionObserver']) Object.defineProperty(globalThis,key,{configurable:true,value:window[key]});
globalThis.getComputedStyle = window.getComputedStyle.bind(window); globalThis.IS_REACT_ACT_ENVIRONMENT = true;
const src = fileURLToPath(new URL('../src/',import.meta.url));
const bundle = await buildOnce({ configFile:false,logLevel:'silent',define:{'process.env.NODE_ENV':'"development"'}, plugins:[{name:'routine-failure-tests',resolveId:id=>id.endsWith('virtual:failures')?'\0failures':undefined,load:id=>id==='\0failures'?`export {createElement,act} from 'react'; export {createRoot} from 'react-dom/client'; export * from ${JSON.stringify(src+'lib/routineAlerts.ts')}; export * from ${JSON.stringify(src+'lib/routines.ts')}; export {Details, RoutineDetail, RoutineRow} from ${JSON.stringify(src+'components/Details.tsx')}; export {useApp} from ${JSON.stringify(src+'store.ts')}; export {refreshRoutineRuns} from ${JSON.stringify(src+'store/routineRuns.ts')}; export {t3, T3RpcError} from ${JSON.stringify(src+'lib/t3.ts')};`:undefined}],ssr:{noExternal:true},build:{ssr:'virtual:failures',write:false, rollupOptions: { output: { codeSplitting: false } } }});
const temp = await mkdtemp(join(tmpdir(),'bot-routine-failure-tests-')); const file=join(temp,'test.mjs'); await writeFile(file,entryChunk(bundle).code);
const {createElement:h,act,createRoot,Details,RoutineDetail,RoutineRow,useApp,t3,...r} = await import(pathToFileURL(file).href);
after(async()=>{for(const c of channels){c.port1.close();c.port2.close();}await window.happyDOM.close();await rm(temp,{recursive:true,force:true,maxRetries:5});});
const model={instanceId:'provider',model:'example',options:[{id:'effort',value:'high'}]};
const cheap={instanceId:'provider',model:'cheap',options:[{id:'effort',value:'low'}]};
const providers=[{instanceId:'provider',driver:'pi',displayName:'Pi',enabled:true,status:'ready',models:[{slug:'example',name:'Example'},{slug:'cheap',name:'Cheap'}]}];
const bot={slug:'lab',name:'Lab',projectId:'project',mainThreadId:'thread',model};
// enabled:false keeps the pre-existing row copy ("Paused · …") unless a test says otherwise.
const original={id:'routine-1',title:'Check example',prompt:'Read example data',enabled:false,schedule:{type:'fixed_time',timeOfDay:'09:00',weekdays:[1,2,3,4,5]},projectId:'project',threadId:'own-thread',workspaceStrategy:{type:'worktree',baseRef:'main',branch:'example',startFromOrigin:true},modelSelection:model,runtimeMode:'auto',interactionMode:'plan',runCount:4,lastRunAt:'2026-11-19T03:30:00Z',lastRunStatus:'failed',lastRunError:null,nextRunAt:null};
const R='threebot-routine:';
const own=(id,extra={})=>({id,title:'Check example',status:'completed',latestRunId:`${id}-run`,latestRunCompletedAt:'2026-11-19T03:31:00Z',pendingRuntimeRequest:null,archivedAt:null,lineage:{parentThreadId:null,relationshipToParent:null,rootThreadId:id},...extra});
const failedRef=(extra={})=>({threadId:'own-thread',runId:'run-3',at:'2026-11-19T03:30:00Z',status:'failed',consecutiveFailures:3,...extra});
let root,host,calls,transport,fetches;
beforeEach(()=>{
 calls=[];fetches=[];
 // T3 answers with the task as it is now, so a store update made by the test is not lost.
 transport=async(tag,payload)=>({task:{...(useApp.getState().tasks.find(task=>task.id===payload?.id)??original),...payload}});
 t3.call=async(tag,payload)=>{calls.push({tag,payload});return transport(tag,payload);};
 t3.dispatch=async command=>{calls.push({tag:'dispatch',payload:command});return {sequence:1};};
 globalThis.fetch=async(url,init)=>{fetches.push(String(url));return new Response('{}',{status:404});};
 useApp.setState({bots:{lab:bot},threads:{},tasks:[structuredClone(original)],machines:null,routineRuns:{},routineRunsStale:{},providers,settings:{...useApp.getState().settings,timezone:'Europe/Madrid'}});
 host=document.createElement('main');document.body.append(host);root=createRoot(host);
});
afterEach(async()=>{await act(async()=>root.unmount());document.body.replaceChildren();});
const click=async(el)=>{assert.ok(el);await act(async()=>el.click());};
const button=text=>[...document.querySelectorAll('button')].find(el=>el.textContent.trim()===text);
const modelRow=(name: string)=>[...document.querySelectorAll<HTMLElement>('[role="radio"]')].find(el=>el.textContent?.includes(name));
const render=async(el)=>act(async()=>root.render(el));
// The app's detail follows the store, so a save changes the routine it is showing.
const LiveRoutine=({bot:b,task:t})=>{const tasks=useApp(s=>s.tasks);return h(RoutineDetail,{bot:b,task:tasks.find(x=>x.id===t.id)??t,onBack(){},onEdit(){}});};
const historyHeading=()=>[...document.querySelectorAll<HTMLElement>('div[tabindex="-1"]')].find(el=>el.textContent.trim().startsWith('History'));

// ---- the pure helpers ---------------------------------------------------------------------------

test('only a proven, current streak is worth showing',()=>{
 const task={lastRunAt:'2026-11-19T03:30:00Z'};
 const streak=(extra={})=>r.observedFailureStreak({task,runRef:failedRef(),stale:false,local:true,thread:null,...extra});
 assert.equal(r.REPEATED_FAILURE_THRESHOLD,3);
 assert.equal(streak(),3);
 assert.equal(streak({runRef:failedRef({consecutiveFailures:5})}),5);
 assert.equal(streak({runRef:failedRef({consecutiveFailures:2})}),0,'two is not a streak yet');
 assert.equal(streak({runRef:failedRef({consecutiveFailures:0})}),0);
 assert.equal(streak({runRef:undefined}),0,'no observed run, no claim');
 assert.equal(streak({local:false}),0,'another machine’s run is never read here');
 assert.equal(streak({stale:true}),0,'a failed read is not evidence');
 assert.equal(streak({runRef:failedRef({status:'completed'})}),0,'the newest run did not fail');
 assert.equal(streak({runRef:failedRef({consecutiveFailures:undefined})}),0,'a gateway without the count proves nothing');
 for(const bad of [1.5,-1,201,202.25,NaN,Infinity,'3',null]){assert.equal(streak({runRef:failedRef({consecutiveFailures:bad})}),0,`${String(bad)} is not a count`);}
 // T3's dispatch status describes the launch, never the run.
 assert.equal(r.observedFailureStreak({task:{...task,lastRunStatus:'succeeded'},runRef:failedRef(),stale:false,local:true,thread:null}),3);
 assert.equal(streak({task:{lastRunAt:'2026-11-19T03:30:06Z'}}),0,'a newer dispatch has no observed run yet');
 assert.equal(streak({task:{lastRunAt:'2026-11-19T03:30:05Z'}}),3,'within five seconds it is the same dispatch');
 assert.equal(streak({task:{lastRunAt:null}}),3,'no dispatch time leaves the run as the newest evidence');
});

test('a live thread that contradicts the failed run cancels the streak',()=>{
 const task={lastRunAt:'2026-11-19T03:30:00Z'};
 const streak=(thread)=>r.observedFailureStreak({task,runRef:failedRef(),stale:false,local:true,thread});
 assert.equal(streak({latestRunId:'run-3',status:'failed',activityRunStatus:null}),3,'the same run, still failed');
 assert.equal(streak({latestRunId:'run-3',status:'completed',activityRunStatus:'completed'}),0);
 assert.equal(streak({latestRunId:'run-3',status:'running',activityRunStatus:'running'}),0,'it is running again');
 assert.equal(streak({latestRunId:'manual-run',status:'completed',activityRunStatus:'completed'}),3,'another run in that thread says nothing about ours');
 assert.equal(streak({latestRunId:'run-3',status:'failed',activityRunStatus:'completed'}),0,'the live activity wins over the shell status');
});

test('a failure count is a safe whole number from 0 to 200 or nothing at all',()=>{
 assert.equal(r.validFailureCount(0),0);
 assert.equal(r.validFailureCount(3),3);
 assert.equal(r.validFailureCount(200),200);
 for(const bad of [201,-1,1.5,Number.MAX_SAFE_INTEGER+1,'3',null,undefined,NaN,true,{},[]]) assert.equal(r.validFailureCount(bad),undefined,String(bad));
});

test('a routine belongs to this gateway only when its machine is this one',()=>{
 assert.equal(r.isLocalRoutineTask({}),true,'this machine’s routines carry no machine');
 assert.equal(r.isLocalRoutineTask({environmentId:'local'}),true);
 assert.equal(r.isLocalRoutineTask({environmentId:'machine-a'},'machine-a'),true,'this machine’s own environment id');
 assert.equal(r.isLocalRoutineTask({environmentId:'machine-b'},'machine-a'),false);
 assert.equal(r.isLocalRoutineTask({environmentId:'machine-b'},undefined),false,'an unknown machine is never assumed local');
});

// ---- the store --------------------------------------------------------------------------------

const json=(body)=>new Response(JSON.stringify(body),{status:200,headers:{'content-type':'application/json'}});

test('runs of another machine are never asked for nor stored under a matching local id',async()=>{
 const remote={...original,id:'task-shared',environmentId:'machine-b',lastRunStatus:'failed',threadId:null,threadMode:'new_thread'};
 const local={...original,id:'task-shared-local',lastRunStatus:'succeeded'};
 useApp.setState({tasks:[remote,local],machines:[{environmentId:'machine-a',label:'This machine',local:true}],routineRuns:{}});
 const asked=[];
 globalThis.fetch=async(url)=>{asked.push(String(url));return json({tasks:{'task-shared-local':{threadId:'local-thread',runId:'run-l',at:'2026-11-19T03:30:02Z',status:'failed',consecutiveFailures:3}}});};
 await r.refreshRoutineRuns([remote.id,local.id]);
 assert.equal(asked.length,1);
 const requested=new URL(asked[0],'http://x').searchParams.get('tasks').split(',');
 assert.deepEqual(requested,['task-shared-local'],'the paired machine’s routine is not this gateway’s to answer');
 assert.equal(useApp.getState().routineRuns['task-shared'],undefined);
 assert.deepEqual(useApp.getState().routineRuns['task-shared-local'],{threadId:'local-thread',runId:'run-l',at:'2026-11-19T03:30:02Z',status:'failed',consecutiveFailures:3});
});

test('a ref at the same instant is replaced when its run, outcome or streak changed',async()=>{
 const task={...original,id:'task-atomic'};
 useApp.setState({tasks:[task],routineRuns:{'task-atomic':{threadId:'own-thread',runId:'run-3',at:'2026-11-19T03:30:00Z',status:'failed',consecutiveFailures:2}}});
 globalThis.fetch=async()=>json({tasks:{'task-atomic':{threadId:'own-thread',runId:'run-3',at:'2026-11-19T03:30:00Z',status:'failed',consecutiveFailures:3}}});
 await r.refreshRoutineRuns(['task-atomic']);
 assert.equal(useApp.getState().routineRuns['task-atomic'].consecutiveFailures,3,'a count that changed at the same instant is a new observation');
 const same=useApp.getState().routineRuns['task-atomic'];
 await r.refreshRoutineRuns(['task-atomic']);
 assert.equal(useApp.getState().routineRuns['task-atomic'],same,'an identical ref is left alone');
});

test('an answer that started earlier never lands after a later one',async()=>{
 const task={...original,id:'task-order'};
 useApp.setState({tasks:[task],routineRuns:{}});
 const pending=[];
 globalThis.fetch=async()=>new Promise<Response>(resolve=>pending.push({resolve}));
 const first=r.refreshRoutineRuns(['task-order']);
 const second=r.refreshRoutineRuns(['task-order','task-other']);
 await new Promise(resolve=>setTimeout(resolve,5));
 assert.equal(pending.length,2,'two reads that differ run apart');
 pending[1].resolve(json({tasks:{'task-order':{threadId:'own-thread',runId:'run-newer',at:'2026-11-19T03:30:05Z',status:'failed',consecutiveFailures:3}}}));
 await second;
 assert.equal(useApp.getState().routineRuns['task-order'].runId,'run-newer');
 // The older request answers with a newer-looking ref: request order, not payload order, decides.
 pending[0].resolve(json({tasks:{'task-order':{threadId:'own-thread',runId:'run-old',at:'2026-11-19T03:40:00Z',status:'failed',consecutiveFailures:9}}}));
 await first;
 assert.deepEqual(useApp.getState().routineRuns['task-order'],{threadId:'own-thread',runId:'run-newer',at:'2026-11-19T03:30:05Z',status:'failed',consecutiveFailures:3});
});

// ---- the list row -----------------------------------------------------------------------------

test('a proven streak is one explicit line in the row, never only a colour',async()=>{
 const task={...original,id:'task-row',enabled:true,lastRunStatus:'failed'};
 useApp.setState({tasks:[task],routineRuns:{'task-row':failedRef()},routineRunsStale:{}});
 await render(h(RoutineRow,{task,onOpen(){}}));
 assert.match(host.textContent,/3 observed failures · Weekdays at/,'the count is words, before the schedule');
 assert.ok(host.querySelector('.text-danger'),'and it is marked as a failure');
 assert.doesNotMatch(host.textContent,/Failed · /,'the streak replaces the bare failure word');
});

test('another machine’s routine never borrows this gateway’s run, attention or streak',async()=>{
 const remote={...original,id:'task-remote',environmentId:'machine-b',enabled:true,lastRunStatus:'failed'};
 // The same id in this machine's store would be a collision: the ref must not be used for the remote task.
 useApp.setState({tasks:[remote],machines:[{environmentId:'machine-a',label:'Here',local:true}],routineRuns:{'task-remote':failedRef({threadId:'new-run',consecutiveFailures:5})},routineRunsStale:{},threads:{'new-run':own('new-run',{status:'waiting',pendingRuntimeRequest:{id:'request',kind:'approval',blocking:true}})}} as any);
 await render(h(RoutineRow,{task:remote,onOpen(){}}));
 assert.doesNotMatch(host.textContent,/Needs attention/,'a waiting run recorded here belongs to another routine');
 assert.doesNotMatch(host.textContent,/observed failures/,'its five failures are the local collision, not this routine');
 // Its own T3 still records the dispatch, so that much is not borrowed from here.
 assert.match(host.textContent,/Failed · Weekdays at/);
});

// ---- the detail card --------------------------------------------------------------------------

test('one failed run shows its error as plain text and offers the history, not a recovery',async()=>{
 const task={...original,id:'task-one',lastRunError:'Quota exceeded for <b>example</b>'};
 useApp.setState({tasks:[task],routineRuns:{'task-one':failedRef({consecutiveFailures:1})},routineRunsStale:{},threads:{'own-thread':own('own-thread',{status:'failed',latestRunId:'run-3'})}} as any);
 await render(h(RoutineDetail,{bot,task,onBack(){},onEdit(){}}));
 assert.match(host.textContent,/Last run failed/);
 assert.match(host.textContent,/Quota exceeded for <b>example<\/b>/,'the error is text, markup and all');
 assert.equal(Boolean(host.querySelector('b')),false,'a gateway error is never rendered as HTML');
 assert.equal(button('Try another model'),undefined,'one failure is not a streak');
 assert.equal(button('Run now'),undefined,'and nothing offers to run it again');
 assert.ok(button('View history'));
 assert.ok(button('Open conversation'));
 assert.equal(Boolean(document.querySelector('section[aria-labelledby] [role="alert"]')),false,'an old failure is not announced on open');
});

test('a long error is previewed and can be opened and closed again',async()=>{
 const long=['First line of the failure','Second line','Third line','Fourth line','Fifth line is where it goes on','Sixth line closes it'].join('\n');
 const task={...original,id:'task-long',lastRunError:long};
 useApp.setState({tasks:[task],routineRuns:{'task-long':failedRef({consecutiveFailures:1})},routineRunsStale:{}} as any);
 await render(h(RoutineDetail,{bot,task,onBack(){},onEdit(){}}));
 assert.doesNotMatch(host.textContent,/Fifth line/,'the preview stops before the tail');
 const toggle=button('Show full error');
 assert.ok(toggle);
 assert.equal(toggle.getAttribute('aria-expanded'),'false');
 await click(toggle);
 assert.equal(button('Show full error'),undefined);
 const less=button('Show less');
 assert.equal(less?.getAttribute('aria-expanded'),'true');
 assert.match(host.textContent,/Fifth line is where it goes on/,'the whole error is available');
 await click(less);
 assert.ok(button('Show full error'),'and it collapses back');
});

test('three observed failures show the streak, the caveat and the recovery, without running anything',async()=>{
 const task={...original,id:'task-streak',lastRunError:'The provider rejected the request'};
 useApp.setState({tasks:[task],routineRuns:{'task-streak':failedRef({threadId:'own-thread'})},routineRunsStale:{},threads:{'own-thread':own('own-thread',{status:'failed',latestRunId:'run-3'})}} as any);
 await render(h(RoutineDetail,{bot,task,onBack(){},onEdit(){}}));
 assert.match(host.textContent,/3 observed runs failed in a row/);
 assert.match(host.textContent,/Some history may be missing\./);
 assert.match(host.textContent,/The provider rejected the request/);
 assert.ok(button('Try another model'));
 assert.ok(button('View history'));
 assert.ok(button('Open conversation'));
 assert.equal(calls.some(entry=>entry.tag==='scheduledTasks.runNow'),false,'opening the page never starts a run');
});

test('View history moves the keyboard to the History heading, and Open conversation opens the run thread',async()=>{
 const task={...original,id:'task-nav'};
 useApp.setState({tasks:[task],routineRuns:{'task-nav':failedRef()},routineRunsStale:{},threads:{'own-thread':own('own-thread',{status:'failed',latestRunId:'run-3'})}} as any);
 await render(h(RoutineDetail,{bot,task,onBack(){},onEdit(){}}));
 await click(button('View history'));
 const heading=historyHeading();
 assert.ok(heading);
 assert.equal(document.activeElement === heading,true,'the heading takes the keyboard like a jump target');
 await click(button('Open conversation'));
 assert.equal(useApp.getState().selectedThreadId,'own-thread');
});

test('a new model is a separate step: the card asks before anything runs',async()=>{
 const task={...original,id:'task-model',lastRunError:'Rate limited'};
 useApp.setState({tasks:[task],routineRuns:{'task-model':failedRef()},routineRunsStale:{},threads:{'own-thread':own('own-thread',{status:'failed',latestRunId:'run-3'})}} as any);
 await render(h(LiveRoutine,{bot,task}));
 await click(button('Try another model'));
 await act(async()=>modelRow('Cheap').click());
 const saved=calls.find(entry=>entry.tag==='scheduledTasks.upsert');
 assert.deepEqual(saved.payload.modelSelection,{instanceId:'provider',model:'cheap',options:[]},'the pick the sheet offered');
 assert.equal(calls.some(entry=>entry.tag==='scheduledTasks.runNow'),false,'a model change is never a run');
 assert.match(host.textContent,/Model changed\. Run a test now\?/);
 assert.match(host.textContent,/Test runs even while paused\./,'this routine is paused');
 const runNow=button('Run now');
 assert.ok(runNow);
 await click(runNow);
 assert.equal(calls.filter(entry=>entry.tag==='scheduledTasks.runNow').length,1,'Run now is the only thing that runs it');
 assert.equal(button('Run now'),undefined,'the confirmation ends once it ran');
});

test('a recovery is confirmed only for the exact option value that was saved',async()=>{
 const thinking=(value)=>[{id:'thinking',value}];
 const optionDescriptors=[{id:'thinking',type:'boolean',label:'Thinking'}];
 const task={...original,id:'task-typed',modelSelection:{instanceId:'provider',model:'example',options:thinking(true)}};
 useApp.setState({tasks:[task],routineRuns:{'task-typed':failedRef()},routineRunsStale:{},providers:[{...providers[0],models:providers[0].models.map(entry=>({...entry,capabilities:{optionDescriptors}}))}]} as any);
 const cheapWith=(value)=>({instanceId:'provider',model:'cheap',options:thinking(value)});
 const store=(modelSelection)=>act(async()=>useApp.setState({tasks:[{...task,modelSelection}]} as any));
 const recover=async()=>{ await click(button('Try another model')); await act(async()=>modelRow('Cheap').click()); await act(async()=>document.querySelector<HTMLElement>('[aria-label="Close"]')?.click()); };
 await render(h(LiveRoutine,{bot,task}));
 transport=async(tag,payload)=>({task:{...task,...payload,modelSelection:cheapWith('true')}});
 await recover();
 assert.deepEqual(calls.find(entry=>entry.tag==='scheduledTasks.upsert').payload.modelSelection,cheapWith(true));
 assert.doesNotMatch(host.textContent,/Model changed\./,'T3 stored the text, not the option that was picked');
 await store(task.modelSelection);
 transport=async(tag,payload)=>({task:{...task,...payload}});
 await recover();
 assert.match(host.textContent,/Model changed\./);
 await store(cheapWith('true'));
 assert.doesNotMatch(host.textContent,/Model changed\./,'a change made elsewhere ends the confirmation');
});

test('in the chat, a recovery model goes through the move the sheet already asks for',async()=>{
 const chatModel={instanceId:'provider',model:'chat-model',options:[]};
 const chatBot={...bot,model:chatModel};
 const task={...original,id:'task-chat',threadId:'thread',threadMode:'continue',lastRunStatus:'running',modelSelection:chatModel};
 useApp.setState({bots:{lab:chatBot},tasks:[task],routineRuns:{'task-chat':failedRef()},routineRunsStale:{},providers:[{...providers[0],models:[{slug:'chat-model',name:'Chat model'},{slug:'cheap',name:'Cheap'}]}],threads:{thread:{id:'thread',modelSelection:chatModel,latestRunId:'run-3',status:'running'}}} as any);
 transport=async(tag,payload)=>tag==='orchestration.launchThread'?{threadId:'routine-thread'}:{task:{...useApp.getState().tasks.find(entry=>entry.id===task.id),...payload}};
 await render(h(LiveRoutine,{bot:chatBot,task}));
 const tryIt=button('Try another model');
 assert.equal(tryIt?.disabled,true,'a run in progress waits');
 await act(async()=>useApp.setState({tasks:[{...structuredClone(task),lastRunStatus:'failed'}]}));
 await click(button('Try another model'));
 await act(async()=>modelRow('Cheap').click());
 assert.match(document.querySelector('[role="dialog"]').textContent,/Move this routine to its own conversation\?/);
 assert.equal(calls.some(entry=>entry.tag==='orchestration.launchThread'),false,'nothing moves before the confirmation');
 await click(button('Move routine'));
 assert.ok(calls.some(entry=>entry.tag==='orchestration.launchThread'));
 assert.match(host.textContent,/Model changed\. Run a test now\?/);
 assert.equal(document.activeElement?.textContent?.trim(),'Run now','the eye and the keyboard stay on the next step');
 assert.equal(calls.some(entry=>entry.tag==='scheduledTasks.runNow'),false);
});

test('a webhook routine says the next request will run it, without offering a test',async()=>{
 const task={...original,id:'task-hook',schedule:{type:'webhook',signature:null}};
 useApp.setState({tasks:[task],routineRuns:{'task-hook':failedRef()},routineRunsStale:{}} as any);
 await render(h(LiveRoutine,{bot,task}));
 await click(button('Try another model'));
 await act(async()=>modelRow('Cheap').click());
 assert.match(host.textContent,/Model changed\. The next webhook request will run this routine\./);
 assert.equal(button('Run now'),undefined,'a webhook has no test to start from here');
});

test('a routine blocked by policy, or already running, cannot be recovered into a run',async()=>{
 const blocked={...original,id:'task-blocked',blockedByPolicy:'Webhooks are turned off by Example Org.'};
 useApp.setState({tasks:[blocked],routineRuns:{'task-blocked':failedRef()},routineRunsStale:{}} as any);
 await render(h(LiveRoutine,{bot,task:blocked}));
 await click(button('Try another model'));
 await act(async()=>modelRow('Cheap').click());
 const runNow=button('Run now');
 assert.equal(runNow?.disabled,true,'the policy still decides whether it runs');
 // A live update of the stored task, with the model it now runs on: only the run state changes.
 const running={...structuredClone(useApp.getState().tasks.find(entry=>entry.id===blocked.id)),lastRunStatus:'running'};
 await act(async()=>useApp.setState({tasks:[running]}));
 assert.equal(button('Run now')?.disabled,true,'so does a run in progress');
});

test('an ambiguous routine offers no model change, because nobody can say whose it is',async()=>{
 const other={...bot,slug:'other',name:'Other',mainThreadId:'other-thread'};
 const task={...original,id:'task-shared-routine'};
 useApp.setState({bots:{lab:bot,other},tasks:[task],routineRuns:{'task-shared-routine':failedRef()},routineRunsStale:{}} as any);
 await render(h(RoutineDetail,{bot,task,onBack(){},onEdit(){}}));
 assert.match(host.textContent,/Bot association unavailable/);
 assert.equal(button('Try another model'),undefined);
 assert.ok(button('View history'),'its history is still readable');
});

test('keeping the model the chat already runs saves nothing and confirms nothing',async()=>{
 const chatModel={instanceId:'provider',model:'chat-model',options:[]};
 const chatBot={...bot,model:chatModel};
 const task={...original,id:'task-same',threadId:'thread',threadMode:'continue',modelSelection:chatModel};
 useApp.setState({bots:{lab:chatBot},tasks:[task],routineRuns:{'task-same':failedRef()},routineRunsStale:{},providers:[{...providers[0],models:[{slug:'chat-model',name:'Chat model'},{slug:'cheap',name:'Cheap'}]}]} as any);
 await render(h(LiveRoutine,{bot:chatBot,task}));
 await click(button('Try another model'));
 await act(async()=>modelRow('Chat model').click());
 assert.equal(Boolean(document.querySelector('[role="dialog"]')),false,'the sheet closes: there is nothing to change');
 assert.equal(calls.some(entry=>entry.tag==='scheduledTasks.upsert'||entry.tag==='orchestration.launchThread'),false);
 assert.doesNotMatch(host.textContent,/Model changed/);
 assert.equal(button('Run now'),undefined);
});

test('a failed model save is reported in the card and never becomes a confirmation',async()=>{
 const task={...original,id:'task-save-error'};
 useApp.setState({tasks:[task],routineRuns:{'task-save-error':failedRef()},routineRunsStale:{}} as any);
 transport=async(tag)=>{if(tag==='scheduledTasks.upsert')throw new Error('T3 is busy');return {};};
 await render(h(LiveRoutine,{bot,task}));
 await click(button('Try another model'));
 await act(async()=>modelRow('Cheap').click());
 const alert=[...host.querySelectorAll('[role="alert"]')].find(el=>/T3 is busy/.test(el.textContent));
 assert.ok(alert,'the failure is shown where the action was');
 assert.ok(alert.closest('section[aria-labelledby]'),'inside the card that offered it');
 assert.doesNotMatch(host.textContent,/Model changed/);
 assert.equal(button('Run now'),undefined);
 assert.equal(calls.some(entry=>entry.tag==='scheduledTasks.runNow'),false);
});

test('the previous run’s error is the headline while a new run is going',async()=>{
 const task={...original,id:'task-running',lastRunStatus:'running',lastRunError:'Timed out'};
 useApp.setState({tasks:[task],routineRuns:{'task-running':failedRef({consecutiveFailures:1})},routineRunsStale:{}} as any);
 await render(h(RoutineDetail,{bot,task,onBack(){},onEdit(){}}));
 assert.match(host.textContent,/Previous run failed/,'the run in progress is not the one that failed');
 assert.match(host.textContent,/Timed out/);
 assert.equal(button('Try another model'),undefined);
});

test('lastRunStatus=succeeded with lastRunInProgress=true is treated as running for previous error headline and recovery buttons',async()=>{
 const task={...original,id:'task-in-progress',lastRunStatus:'succeeded',lastRunInProgress:true,lastRunError:'Timed out'};
 useApp.setState({tasks:[task],routineRuns:{'task-in-progress':failedRef({consecutiveFailures:1})},routineRunsStale:{}} as any);
 await render(h(RoutineDetail,{bot,task,onBack(){},onEdit(){}}));
 assert.match(host.textContent,/Previous run failed/);
 assert.doesNotMatch(host.textContent,/Last run failed/);

 // With a repeated failure streak, Try another model is disabled while lastRunInProgress=true.
 useApp.setState({tasks:[task],routineRuns:{'task-in-progress':failedRef({consecutiveFailures:3})},routineRunsStale:{}} as any);
 await render(h(LiveRoutine,{bot,task}));
 assert.equal(button('Try another model')?.disabled,true);

 // Once lastRunInProgress flips false, recovery re-enables.
 await act(async()=>useApp.setState({tasks:[{...structuredClone(task),lastRunInProgress:false}]}));
 assert.equal(button('Try another model')?.disabled,false);
});

test('a routine on another machine says where its history is, and never asks this gateway',async()=>{
 const remote={...original,id:'task-elsewhere',environmentId:'machine-b'};
 useApp.setState({tasks:[remote],machines:[{environmentId:'machine-a',label:'Here',local:true}],routineRuns:{'task-elsewhere':failedRef()},routineRunsStale:{}} as any);
 await render(h(RoutineDetail,{bot,task:remote,onBack(){},onEdit(){}}));
 assert.match(host.textContent,/History is only available on this routine’s machine\./);
 assert.equal(fetches.some(url=>url.startsWith('/api/routine-history')),false,'its runs live in that machine’s T3, not here');
 assert.equal(button('View history'),undefined,'there is nothing here to jump to');
 assert.doesNotMatch(host.textContent,/observed runs failed/);
});

test('opening the history keeps the gateway’s count in the store',async()=>{
 const task={...original,id:'task-history',lastRunAt:'2026-11-19T03:30:00Z'};
 const rows=[{id:'execution:own-thread:run-3',taskId:task.id,at:'2026-11-19T03:30:00Z',status:'failed',trigger:'scheduled',threadId:'own-thread',runId:'run-3',source:'execution'}];
 let count=3;
 globalThis.fetch=async(url)=>{if(String(url).startsWith('/api/routine-history?task='))return json({rows,observingSince:'2026-11-01T00:00:00Z',incomplete:true,observing:true,consecutiveFailures:count});return new Response('{}',{status:404});};
 useApp.setState({tasks:[task],routineRuns:{configStale:false},routineRunsStale:{}} as any);
 await render(h(RoutineDetail,{bot,task,onBack(){},onEdit(){}}));
 assert.deepEqual(useApp.getState().routineRuns[task.id],{threadId:'own-thread',runId:'run-3',at:'2026-11-19T03:30:00Z',status:'failed',consecutiveFailures:3});
 // A newer ref already in the store is not replaced by an older history row.
 useApp.setState({routineRuns:{[task.id]:{threadId:'own-thread',runId:'run-4',at:'2026-11-19T04:30:00Z',status:'failed',consecutiveFailures:4}}});
 count=1;
 await act(async()=>useApp.setState({detailsTab:'details'}));
 await render(h(RoutineDetail,{bot,task:{...task,runCount:5},onBack(){},onEdit(){}}));
 assert.deepEqual(useApp.getState().routineRuns[task.id],{threadId:'own-thread',runId:'run-4',at:'2026-11-19T04:30:00Z',status:'failed',consecutiveFailures:4});
});

test('a paused or blocked routine keeps muted tone instead of painting Paused in danger red',async()=>{
 const paused={...original,id:'task-paused',enabled:false,lastRunStatus:'failed'};
 useApp.setState({tasks:[paused],routineRuns:{'task-paused':failedRef()},routineRunsStale:{}});
 await render(h(RoutineRow,{task:paused,onOpen(){}}));
 assert.match(host.textContent,/Paused · Weekdays at/);
 assert.equal(Boolean(host.querySelector('.text-danger')),false,'Paused is muted even when an older run failed');
});

test('a same-id collision in tasks still queries and updates the local routine',async()=>{
 const remote={...original,id:'task-collide',environmentId:'machine-b',lastRunAt:'2026-11-19T05:00:00Z'};
 const local={...original,id:'task-collide',environmentId:'machine-a',lastRunAt:'2026-11-19T03:30:00Z'};
 useApp.setState({tasks:[remote,local],machines:[{environmentId:'machine-a',label:'Here',local:true}],routineRuns:{}});
 const asked=[];
 globalThis.fetch=async(url)=>{asked.push(String(url));return json({tasks:{'task-collide':{threadId:'local-thread',runId:'run-local',at:'2026-11-19T03:30:01Z',status:'failed',consecutiveFailures:3}}});};
 await r.refreshRoutineRuns(['task-collide']);
 assert.equal(asked.length,1,'the local routine is still queried even when a remote routine shares its id');
 assert.equal(useApp.getState().routineRuns['task-collide']?.consecutiveFailures,3);
});

test('the history’s count is updated when the run is the same but the streak grew',async()=>{
 const task={...original,id:'task-growth',lastRunAt:'2026-11-19T03:30:00Z'};
 const rows=[{id:'execution:own-thread:run-3',taskId:task.id,at:'2026-11-19T03:30:00Z',status:'failed',trigger:'scheduled',threadId:'own-thread',runId:'run-3',source:'execution'}];
 globalThis.fetch=async(url)=>{if(String(url).startsWith('/api/routine-history?task='))return json({rows,observingSince:'2026-11-01T00:00:00Z',incomplete:true,observing:true,consecutiveFailures:3});return new Response('{}',{status:404});};
 useApp.setState({tasks:[task],routineRuns:{[task.id]:{threadId:'own-thread',runId:'run-3',at:'2026-11-19T03:30:00Z',status:'failed',consecutiveFailures:2}},routineRunsStale:{}} as any);
 await render(h(RoutineDetail,{bot,task,onBack(){},onEdit(){}}));
 assert.equal(useApp.getState().routineRuns[task.id].consecutiveFailures,3,'the same run at the same instant, with one more failure behind it');
});
