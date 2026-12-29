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
const window = domWindow(new Window({ url: 'http://routines.test' }));
for (const key of ['window','document','navigator','HTMLElement','Element','Node','Event','MouseEvent','localStorage','requestAnimationFrame','cancelAnimationFrame','IntersectionObserver']) Object.defineProperty(globalThis,key,{configurable:true,value:window[key]});
globalThis.getComputedStyle = window.getComputedStyle.bind(window); globalThis.IS_REACT_ACT_ENVIRONMENT = true;
const src = fileURLToPath(new URL('../src/',import.meta.url));
const bundle = await buildOnce({ configFile:false,logLevel:'silent',define:{'process.env.NODE_ENV':'"development"'}, plugins:[{name:'routine-tests',resolveId:id=>id.endsWith('virtual:routines')?'\0routines':undefined,load:id=>id==='\0routines'?`export {createElement,act} from 'react'; export {createRoot} from 'react-dom/client'; export * from ${JSON.stringify(src+'lib/routines.ts')}; export * from ${JSON.stringify(src+'lib/routineReports.ts')}; export * from ${JSON.stringify(src+'lib/routineAlerts.ts')}; export {chatDraft} from ${JSON.stringify(src+'lib/chatDrafts.ts')}; export {Details, DetailsRoutinesTab, RoutineDetail, RoutineRow} from ${JSON.stringify(src+'components/Details.tsx')}; export {modelWithDetail} from ${JSON.stringify(src+'components/ModelPicker.tsx')}; export {useApp} from ${JSON.stringify(src+'store.ts')}; export {refreshRoutineRuns} from ${JSON.stringify(src+'store/routineRuns.ts')}; export {t3, T3RpcError, environmentT3} from ${JSON.stringify(src+'lib/t3.ts')}; export {resetT3Features} from ${JSON.stringify(src+'lib/t3Extensions.ts')};`:undefined}],ssr:{noExternal:true},build:{ssr:'virtual:routines',write:false, rollupOptions: { output: { codeSplitting: false } } }});
const temp = await mkdtemp(join(tmpdir(),'bot-routine-tests-')); const file=join(temp,'test.mjs'); await writeFile(file,entryChunk(bundle).code);
const {createElement:h,act,createRoot,chatDraft,Details,DetailsRoutinesTab,RoutineDetail,RoutineRow,modelWithDetail,useApp,t3,T3RpcError,resetT3Features,...r} = await import(pathToFileURL(file).href);
after(async()=>{for(const c of channels){c.port1.close();c.port2.close();}await window.happyDOM.close();await rm(temp,{recursive:true,force:true});});
const model={instanceId:'provider',model:'example',options:[{id:'effort',value:'high'}]};
const bot={slug:'lab',name:'Lab',projectId:'project',mainThreadId:'thread',model};
const original={id:'routine-1',title:'Check example',prompt:'Read example data',enabled:false,schedule:{type:'fixed_time',timeOfDay:'09:00',weekdays:[1,2,3,4,5]},projectId:'project',threadId:null,workspaceStrategy:{type:'worktree',baseRef:'main',branch:'example',startFromOrigin:true},modelSelection:model,runtimeMode:'auto',interactionMode:'plan',runCount:4,lastRunAt:'2026-10-30T08:00:00Z',lastRunStatus:'succeeded',lastRunError:null,nextRunAt:null};
let root,host,calls,transport;
beforeEach(()=>{calls=[];transport=async(tag,payload)=>({task:{...original,...payload}});t3.call=async(tag,payload)=>{calls.push({tag,payload});return transport(tag,payload);};t3.dispatch=async command=>{calls.push({tag:'dispatch',payload:command});return {sequence:1};};chatDraft(bot,bot.mainThreadId).setText('');globalThis.fetch=async()=>new Response('{}',{status:404});resetT3Features({});useApp.setState({bots:{lab:bot},threads:{},tasks:[structuredClone(original)],detailsTab:'details',runtimeFeatures:{...useApp.getState().runtimeFeatures,scheduledTaskGateScripts:false},settings:{...useApp.getState().settings,timezone:'Europe/Madrid'}});host=document.createElement('main');document.body.append(host);root=createRoot(host);});
afterEach(async()=>{await act(async()=>root.unmount());document.body.replaceChildren();});
const click=async(el)=>{assert.ok(el);await act(async()=>el.click());};
// What the app does: the open routine follows the store, so a move changes its own view.
const LiveRoutine=({bot:b,task:t})=>{const tasks=useApp(s=>s.tasks);return h(RoutineDetail,{bot:b,task:tasks.find(x=>x.id===t.id)??t,onBack(){},onEdit(){}});};
const button=text=>[...document.querySelectorAll('button')].find(el=>el.textContent.trim()===text);
const modelRow=(name: string)=>[...document.querySelectorAll<HTMLElement>('[role="radio"]')].find(el=>el.textContent?.includes(name));
const render=async(el)=>act(async()=>root.render(el));

test('edit keeps identity, paused state, runtime, model and workspace; history is never sent as an input',()=>{
 const result=r.routineInput({task:original,bot,title:'Changed',prompt:'Changed instruction',schedule:original.schedule,commandId:'save-1'});
 assert.equal(result.id,original.id);assert.equal(result.requireExisting,true);assert.equal(result.enabled,false);assert.equal(result.threadId,null);assert.deepEqual(result.workspaceStrategy,original.workspaceStrategy);assert.deepEqual(result.modelSelection,model);assert.equal(result.runtimeMode,'auto');assert.equal(result.interactionMode,'plan');assert.ok(!('runCount' in result));assert.ok(!('lastRunAt' in result));
});
test('new routine starts paused and refuses missing model or malformed schedule',()=>{
 const input=r.routineInput({bot,title:'New',prompt:'Do it',schedule:{type:'interval',everyMs:60000},commandId:'new'}); assert.equal(input.enabled,false);assert.equal(input.runtimeMode,'approval-required');assert.equal(input.id,undefined);assert.equal(input.threadId,'thread');
 assert.throws(()=>r.routineInput({bot:{...bot,model:null},title:'x',prompt:'y',schedule:original.schedule,commandId:'a'}),/model/);
 for(const schedule of [{type:'interval',everyMs:59000},{type:'fixed_time',timeOfDay:'24:00'},{type:'fixed_time',timeOfDay:'09:00',weekdays:[7]}])assert.throws(()=>r.parseSchedule(schedule));
 assert.throws(()=>r.parseRoutineTask({...original,workspaceStrategy:null}));
});
test('webhook editing keeps signature metadata, dedupe and filters without copying credentials into input',()=>{
 const task={...original,schedule:{type:'webhook',signature:{header:'x-signature',encoding:'hex',prefix:'sha256='},filters:[{path:'body.action',op:'equals',value:'opened'}],dedupe:{replayKey:'{{headers.x-id}}',coalesceWindowSeconds:120},maxDeliveryAgeMinutes:30},webhook:{url:'https://example.invalid/private-token',path:'/private-token',hasSecret:true}};
 const input=r.routineInput({task,bot,title:task.title,prompt:task.prompt,schedule:task.schedule,commandId:'hook'});assert.deepEqual(input.schedule,task.schedule);assert.ok(!JSON.stringify(input).includes('private-token'));assert.ok(!('secret' in input.schedule.signature));
 assert.throws(()=>r.parseSchedule({...task.schedule,dedupe:{replayKey:'not-a-template'}}),/template/);
 assert.throws(()=>r.parseFilters([{path:'secret',op:'exists'}]));
});
test('schedule wording keeps exact interval and weekdays, and dates account for DST without changing schedule',()=>{
 assert.equal(r.scheduleText({schedule:{type:'interval',everyMs:90000}}),'Every 90 seconds');assert.match(r.scheduleText(original),/Weekdays.*server time/);
 assert.match(r.routineDate('2026-03-29T00:30:00Z','Europe/Madrid'),/1:30|01:30/);assert.match(r.routineDate('2026-03-29T01:30:00Z','Europe/Madrid'),/3:30|03:30/);
 assert.match(r.routineDate('2026-10-25T00:30:00Z','Europe/Madrid'),/2:30|02:30/);assert.match(r.routineDate('2026-10-25T01:30:00Z','Europe/Madrid'),/2:30|02:30/);
 assert.equal(original.schedule.timeOfDay,'09:00');assert.equal(r.dispatchStatus('succeeded'),'Dispatched');assert.equal(r.dispatchStatus('failed'),'Dispatch failed');
});
test('editing a routine prepares chat without changing its stored settings or history',async()=>{
 const b={...bot,shape:'blob',color:'blue'};useApp.setState({bots:{lab:b}});
 const before=structuredClone(useApp.getState().tasks);
 await render(h(Details,{bot:b,threadId:null}));
 await click([...host.querySelectorAll('button')].find(el=>el.textContent.startsWith(original.title)));
 await click(button('Edit in chat'));
 assert.equal(chatDraft(b,b.mainThreadId).getSnapshot().text,'Edit your routine: Check example');
 assert.equal(useApp.getState().selectedThreadId,null);
 assert.equal(useApp.getState().detailsOpen,false);
 assert.deepEqual(useApp.getState().tasks,before);
 assert.equal(calls.some(c=>c.tag.startsWith('scheduledTasks.')),false);
});

test('routine chat editing preserves the existing draft and never submits automatically',async()=>{
 const b={...bot,shape:'blob',color:'blue'};useApp.setState({bots:{lab:b}});
 chatDraft(b,b.mainThreadId).setText('Keep my draft');
 await render(h(Details,{bot:b,threadId:null}));
 await click([...host.querySelectorAll('button')].find(el=>el.textContent.startsWith(original.title)));
 await click(button('Edit in chat'));
 assert.equal(chatDraft(b,b.mainThreadId).getSnapshot().text,'Keep my draft\n\nEdit your routine: Check example');
 assert.equal(calls.some(c=>c.tag==='scheduledTasks.upsert'||c.payload?.type==='message.dispatch'),false);
});

test('new routine routes to chat and leaves existing routines intact',async()=>{
 const b={...bot,shape:'blob',color:'blue'};useApp.setState({bots:{lab:b}});
 await render(h(Details,{bot:b,threadId:null}));
 await click(document.querySelector('[aria-label="New routine"]'));
 assert.equal(chatDraft(b,b.mainThreadId).getSnapshot().text,'Set up a routine');
 assert.deepEqual(useApp.getState().tasks,[original]);
 assert.equal(document.querySelector('.routine-editor'),null);
 assert.equal(calls.some(c=>c.tag==='scheduledTasks.upsert'),false);
});

test('list pause failure keeps authoritative switch and schedule wording',async()=>{
 transport=async()=>{throw Error('Denied');};await render(h(RoutineRow,{task:original,onOpen(){}}));assert.match(host.textContent,/Paused.*Weekdays/);await click(document.querySelector('[role="switch"]'));assert.equal(document.querySelector('[role="switch"]').getAttribute('aria-checked'),'false');assert.match(host.textContent,/Denied/);
});
test('detail shows one history list; delete waits for confirmation and acknowledgement',async()=>{
 let back=false;await render(h(RoutineDetail,{bot,task:original,onBack(){back=true;},onEdit(){}}));assert.match(host.textContent,/History/);assert.doesNotMatch(host.textContent,/Last dispatch summary|Recorded run history|Rotate URL token/);assert.match(host.textContent,/not available on this gateway/);assert.ok(!host.textContent.includes('Next:'));
 await click(button('Delete routine'));assert.equal(calls.length,0);transport=async()=>{throw Error('Denied');};await click(button('Delete'));assert.equal(back,false);assert.equal(useApp.getState().tasks.length,1);assert.match(host.textContent,/Denied/);
 transport=async()=>({id:original.id});await click(button('Delete'));assert.equal(back,true);assert.equal(useApp.getState().tasks.length,0);
});
test('redacted webhook diagnostics never return payload, headers, prompts, errors or tokens',async()=>{
 transport=async()=>({deliveries:[{id:'delivery',receivedAt:'2026-10-31T00:00:00Z',outcome:'filtered',signatureVerified:false,body:'PRIVATE',headers:{token:'PRIVATE'},error:'PRIVATE',renderedPrompt:'PRIVATE'}]});const deliveries=await r.webhookDeliveries('routine-1');assert.equal(deliveries[0].outcome,'filtered');assert.ok(!JSON.stringify(deliveries).includes('PRIVATE'));
});

for (const runtimeMode of ['approval-required','auto-accept-edits','auto','full-access']) test(`editor retains T3 runtime mode ${runtimeMode}`,()=>{assert.equal(r.parseRoutineTask({...original,runtimeMode}).runtimeMode,runtimeMode);});

test('webhook Test is unavailable because T3 runNow rejects webhook tasks',async()=>{const task={...original,schedule:{type:'webhook',signature:null}};await assert.rejects(r.testRoutine(task),/private URL/);assert.equal(calls.length,0);await render(h(RoutineDetail,{bot,task,onBack(){},onEdit(){}}));assert.equal(button('Test'),undefined);assert.match(host.textContent,/Paused.*When a webhook is called/);});

test('mobile Back returns from routine to list, then profile; changing Bot closes its routine view',async()=>{
 const b={...bot,shape:'blob',color:'blue'};useApp.setState({bots:{lab:b},detailsTab:'details'});
 await render(h(Details,{bot:b,threadId:null}));await click(document.querySelector('.profile-actions button'));await click([...host.querySelectorAll('button')].find(el=>el.textContent.startsWith(original.title)));
 assert.match(host.textContent,/History/);await click(document.querySelector('.details-back'));assert.ok(!host.textContent.includes('History'));assert.match(document.querySelector('.details-page-title').textContent,/Routines/);
 await click(document.querySelector('[aria-label="New routine"]'));assert.equal(document.querySelector('.routine-editor'),null);assert.match(chatDraft(b,b.mainThreadId).getSnapshot().text,/Set up a routine/);
 const other={...b,slug:'other',projectId:'other-project'};useApp.setState({bots:{lab:b,other}});await render(h(Details,{bot:other,threadId:null}));assert.equal(document.querySelector('.routine-editor'),null);assert.ok(!host.textContent.includes(original.title));
});
test('repeated Test clicks dispatch once while pending',async()=>{
 let resolve;transport=()=>new Promise(r=>{resolve=r;});
 await render(h(RoutineDetail,{bot,task:original,onBack(){},onEdit(){}}));
 await act(async()=>{const b=button('Test');b.click();b.click();});
 assert.equal(calls.filter(c=>c.tag==='scheduledTasks.runNow').length,1);await act(async()=>resolve({task:original}));
});

test('webhook details expose no technical form or token rotation controls',async()=>{
 const task={...original,schedule:{type:'webhook',signature:{header:'x-signature',encoding:'base64',prefix:'sha256='}}};
 await render(h(RoutineDetail,{bot,task,onBack(){},onEdit(){}}));
 assert.doesNotMatch(host.textContent,/Coalesce key|Replay key|Signature header|Encoding|Prefix|Base64|HMAC|Rotate URL token/);
 assert.equal(calls.length,0);
});

test('editing an open routine closes the detail and does not mount a technical editor',async(t)=>{
 const b={...bot,shape:'blob',color:'blue'};useApp.setState({bots:{lab:b},detailsTab:'details'});
 await render(h(Details,{bot:b,threadId:null}));await click([...host.querySelectorAll('button')].find(el=>el.textContent.startsWith(original.title)));
 const errors=t.mock.method(console,'error',()=>{});await click(button('Edit in chat'));
 assert.equal(document.querySelector('.routine-editor'),null);
 assert.ok(!errors.mock.calls.some(call=>String(call.arguments[0]).includes('same key')));
 assert.match(chatDraft(b,b.mainThreadId).getSnapshot().text,/Edit your routine/);
});

test('one-time routines from T3 0.1.7+ parse, read as a date and keep working controls',async()=>{
 const task={...original,schedule:{type:'once',runAt:'2026-11-20T09:30:00+01:00'},blockedByPolicy:undefined};
 assert.deepEqual(r.parseSchedule(task.schedule),task.schedule);
 for(const schedule of [{type:'once',runAt:'2026-11-20T09:30'},{type:'once',runAt:'soon+01:00'},{type:'once'}])assert.throws(()=>r.parseSchedule(schedule));
 const text=r.scheduleText(task,'Europe/Madrid');assert.match(text,/^Once, /);assert.match(text,/9:30|09:30/);assert.match(text,/2026/);assert.doesNotMatch(text,/webhook/);
 await render(h(RoutineRow,{task,onOpen(){}}));assert.match(host.textContent,/Paused · Once, /);
 await click(document.querySelector('[role="switch"]'));assert.deepEqual(calls.at(-1),{tag:'scheduledTasks.setEnabled',payload:{id:task.id,enabled:true}});assert.equal(document.querySelector('[role="alert"]'),null);
 const input=r.routineInput({task,bot,title:task.title,prompt:task.prompt,schedule:task.schedule,commandId:'once'});assert.deepEqual(input.schedule,task.schedule);
});
test('a routine an administrator policy blocks says why',async()=>{
 const task={...original,enabled:true,blockedByPolicy:'Webhooks are turned off by Example Org.'};
 assert.equal(r.parseRoutineTask(task).blockedByPolicy,task.blockedByPolicy);
 await render(h(RoutineRow,{task,onOpen(){}}));assert.match(host.textContent,/Blocked · Weekdays/);
 await render(h(RoutineDetail,{bot,task,onBack(){},onEdit(){}}));assert.match(host.textContent,/This routine can’t run: Webhooks are turned off by Example Org\./);
});

test('queued routine runs parse optional lastRunQueued, omit sendMode/lastRunQueued on upsert and show Queued state with precedence',async()=>{
 assert.equal('lastRunQueued' in r.parseRoutineTask(original),false,'older servers omitting lastRunQueued parse cleanly');
 assert.equal(r.parseRoutineTask({...original,lastRunQueued:true}).lastRunQueued,true);
 assert.equal(r.parseRoutineTask({...original,lastRunQueued:false}).lastRunQueued,false);
 const queuedTask={...original,enabled:true,lastRunStatus:'succeeded',lastRunQueued:true};
 const input=r.routineInput({task:queuedTask,bot,title:queuedTask.title,prompt:queuedTask.prompt,schedule:queuedTask.schedule,commandId:'queued-1'});
 assert.equal('lastRunQueued' in input,false);
 assert.equal('sendMode' in input,false);
 const saved=r.routineSaveInput(r.parseRoutineTask(queuedTask),{title:'Renamed'});
 assert.equal('lastRunQueued' in saved,false);
 assert.equal('sendMode' in saved,false);

 await render(h(RoutineRow,{task:queuedTask,onOpen(){}}));
 assert.match(host.textContent,/Queued · Weekdays/);
 assert.equal(host.querySelector('.text-danger'),null);
 assert.equal(host.querySelector('.text-attention'),null);

 // Not queued when lastRunQueued is false/omitted or lastRunStatus is not succeeded.
 await render(h(RoutineRow,{task:{...queuedTask,lastRunQueued:false},onOpen(){}}));
 assert.doesNotMatch(host.textContent,/Queued · /);
 await render(h(RoutineRow,{task:{...queuedTask,lastRunStatus:'running'},onOpen(){}}));
 assert.doesNotMatch(host.textContent,/Queued · /);

 // Higher-precedence states win over Queued: paused, blocked, failed.
 await render(h(RoutineRow,{task:{...queuedTask,enabled:false},onOpen(){}}));
 assert.match(host.textContent,/Paused · Weekdays/);
 assert.doesNotMatch(host.textContent,/Queued · /);
 await render(h(RoutineRow,{task:{...queuedTask,blockedByPolicy:'Policy'},onOpen(){}}));
 assert.match(host.textContent,/Blocked · Weekdays/);
 assert.doesNotMatch(host.textContent,/Queued · /);
 await render(h(RoutineRow,{task:{...queuedTask,lastRunStatus:'failed'},onOpen(){}}));
 assert.match(host.textContent,/Failed · Weekdays/);
 assert.doesNotMatch(host.textContent,/Queued · /);
});
test('a bound routine can start fresh each run where T3 supports thread modes, and keeps everything else',async()=>{
 const task={...original,threadId:'thread',threadMode:'continue',workspaceStrategy:{type:'root'}};
 assert.equal(r.parseRoutineTask(task).threadMode,'continue');assert.equal('threadMode' in r.parseRoutineTask(original),false);
 assert.throws(()=>r.parseRoutineTask({...task,threadMode:'elsewhere'}),/destination/);
 assert.equal(r.threadMode(original),'new_thread');assert.equal(r.threadMode({...original,threadId:'thread'}),'continue');
 const features=useApp.getState().runtimeFeatures;
 useApp.setState({runtimeFeatures:{...features,scheduledTaskThreadModes:false}});
 await render(h(RoutineDetail,{bot,task,onBack(){},onEdit(){}}));assert.doesNotMatch(host.textContent,/Start fresh each run/,'older T3 ignores the mode, so no switch');
 await act(async()=>useApp.setState({runtimeFeatures:{...features,scheduledTaskThreadModes:true}}));
 await render(h(RoutineDetail,{bot,task:original,onBack(){},onEdit(){}}));assert.doesNotMatch(host.textContent,/Start fresh each run/,'a routine that starts a new conversation each run has no switch');
 await render(h(RoutineDetail,{bot,task,onBack(){},onEdit(){}}));
 const toggle=host.querySelector('[role="switch"]');assert.equal(toggle.getAttribute('aria-labelledby'),'routine-fresh-label');assert.equal(toggle.getAttribute('aria-checked'),'false');assert.match(host.textContent,/continues the conversation/);
 await click(toggle);
 const saved=calls.find(c=>c.tag==='scheduledTasks.upsert');assert.ok(saved);
 assert.equal(saved.payload.threadMode,'fresh_session');assert.equal(saved.payload.id,task.id);assert.equal(saved.payload.requireExisting,true);assert.equal(saved.payload.threadId,'thread');assert.equal(saved.payload.enabled,false);assert.deepEqual(saved.payload.modelSelection,model);assert.equal(saved.payload.runtimeMode,'auto');assert.deepEqual(saved.payload.schedule,task.schedule);
 assert.equal(useApp.getState().tasks.find(t=>t.id===task.id).threadMode,'fresh_session');
 await render(h(RoutineDetail,{bot,task:useApp.getState().tasks.find(t=>t.id===task.id),onBack(){},onEdit(){}}));
 assert.equal(host.querySelector('[role="switch"]').getAttribute('aria-checked'),'true');assert.match(host.textContent,/Lab keeps its memory and files/);
});
test('a routine in the chat keeps the chat model until a different one is picked, then moves to its own conversation',async()=>{
 const chatModel={instanceId:'pi',model:'chat-model',options:[]};const ownModel={instanceId:'pi',model:'cheap',options:[{id:'thinking',value:'low'}]};
 useApp.setState({bots:{lab:{...bot,model:chatModel}},threads:{thread:{id:'thread',modelSelection:chatModel}}});
 transport=async(tag,payload)=>tag==='orchestration.launchThread'?{threadId:'routine-thread'}:{task:{...original,...payload}};
 const task={...original,threadId:'thread',threadMode:'continue',modelSelection:chatModel};
 assert.equal(r.routineDestination(task,bot),'chat');
 assert.equal(await r.setRoutineModel(task,bot,chatModel),null);
 assert.equal(calls.length,0,'keeping the chat model is not a move');
 const moved=await r.setRoutineModel(task,bot,ownModel);
 assert.equal(moved.threadId,'routine-thread');
 const launch=calls.find(c=>c.tag==='orchestration.launchThread').payload;
 assert.equal(launch.projectId,'project');assert.equal(launch.title,task.title);assert.deepEqual(launch.modelSelection,ownModel);assert.deepEqual(launch.workspaceStrategy,{type:'root'});assert.equal(launch.runtimeMode,'auto');assert.equal(launch.interactionMode,'plan');assert.equal('initialMessage' in launch,false);
 const saved=calls.find(c=>c.tag==='scheduledTasks.upsert').payload;
 assert.equal(saved.id,task.id);assert.equal(saved.requireExisting,true);assert.equal(saved.threadId,'routine-thread');assert.equal(saved.threadMode,'continue');assert.deepEqual(saved.modelSelection,ownModel);assert.deepEqual(saved.workspaceStrategy,{type:'root'});
 assert.equal(useApp.getState().tasks.find(t=>t.id===task.id).threadId,'routine-thread');
});
test('changing the model of a routine that has its own conversation changes that conversation only',async()=>{
 const first={instanceId:'pi',model:'flash',options:[]};const next={instanceId:'antigravity',model:'big',options:[{id:'thinking',value:'high'}]};
 const task={...original,threadId:'routine-thread',threadMode:'fresh_session',modelSelection:first};
 transport=async(tag,payload)=>({task:{...task,...payload}});
 assert.equal(r.routineDestination(task,bot),'own');
 const saved=await r.setRoutineModel(task,bot,next);
 assert.equal(saved.modelSelection.model,'big');
 assert.deepEqual(calls.find(c=>c.tag==='dispatch').payload,{type:'thread.model-selection.set',threadId:'routine-thread',modelSelection:next});
 assert.equal(calls.some(c=>c.tag==='orchestration.launchThread'),false,'the conversation already exists');
 const upsert=calls.find(c=>c.tag==='scheduledTasks.upsert').payload;
 assert.equal(upsert.threadId,'routine-thread');assert.equal(upsert.threadMode,'fresh_session');assert.deepEqual(upsert.modelSelection,next);
});
test('routines T3 starts a thread for just save the model',async()=>{
 const next={instanceId:'pi',model:'cheap',options:[]};
 for(const task of [{...original},{...original,threadId:null,threadMode:'fresh_session'}]){
  calls=[];assert.ok(['new-thread','own-pending'].includes(r.routineDestination(task,bot)));
  transport=async(tag,payload)=>({task:{...task,...payload}});
  await r.setRoutineModel(task,bot,next);
  assert.deepEqual(calls.map(c=>c.tag),['scheduledTasks.upsert']);
  assert.deepEqual(calls[0].payload.modelSelection,next);assert.equal(calls[0].payload.threadId,null);
 }
});
test('a routine with its own conversation can go back to the chat',async()=>{
 const task={...original,threadId:'routine-thread',threadMode:'continue'};
 transport=async(tag,payload)=>({task:{...task,...payload}});
 assert.equal(r.routineDestination(task,bot),'own');
 await r.moveRoutineToChat(task,bot);
 const saved=calls.find(c=>c.tag==='scheduledTasks.upsert').payload;
 assert.equal(saved.threadId,'thread');assert.equal(saved.threadMode,'continue');assert.deepEqual(saved.workspaceStrategy,{type:'root'});
 assert.equal(calls.some(c=>c.tag==='dispatch'||c.tag==='orchestration.launchThread'),false);
 await assert.rejects(r.moveRoutineToChat({...task,threadId:'thread'},bot),/already runs in the chat/);
});
test('edits keep who created the routine and where it came from',()=>{
 const task={...original,createdBy:'agent',creationSource:'mcp',threadId:'thread',threadMode:'continue'};
 assert.equal(r.routineDestination(task,bot),'chat');
 const parsed=r.parseRoutineTask(task);assert.equal(parsed.createdBy,'agent');assert.equal(parsed.creationSource,'mcp');
 const saved=r.routineSaveInput(parsed,{modelSelection:{instanceId:'pi',model:'cheap',options:[]}});assert.equal(saved.createdBy,'agent');assert.equal(saved.creationSource,'mcp');
 const edited=r.routineInput({task,bot,title:task.title,prompt:task.prompt,schedule:task.schedule,commandId:'keep-me'});assert.equal(edited.createdBy,'agent');assert.equal(edited.creationSource,'mcp');
 assert.equal(r.routineSaveInput(r.parseRoutineTask(original)).createdBy,'user');
});

test('the chat routine shows its chat model and the sheet explains what picking another one does',async()=>{
 const chatModel={instanceId:'pi',model:'chat-model',options:[]};
 useApp.setState({bots:{lab:{...bot,model:chatModel}},threads:{thread:{id:'thread',modelSelection:chatModel}},providers:[]});
 const task={...original,threadId:'thread',threadMode:'continue',modelSelection:chatModel};
 await render(h(RoutineDetail,{bot,task,onBack(){},onEdit(){}}));
 assert.match(host.textContent,/Runs with the model of Lab’s chat/);
 await click(button('Use its own model…'));
 const dialog=document.querySelector('[role="dialog"]');
 assert.match(dialog.textContent,/Model for this routine/);
 assert.match(dialog.textContent,/A model of its own means a conversation of its own\. Lab’s chat keeps its model\./);
 assert.equal(calls.some(c=>c.tag==='orchestration.launchThread'),false,'opening the sheet moves nothing');
});
test('picking a model for a chat routine asks inside the sheet before moving it',async()=>{
 const chatModel={instanceId:'pi',model:'chat-model',options:[]};
 useApp.setState({bots:{lab:{...bot,model:chatModel}},threads:{thread:{id:'thread',modelSelection:chatModel}},providers:[{instanceId:'pi',driver:'pi',displayName:'Pi',enabled:true,status:'ready',models:[{slug:'chat-model',name:'Chat model'},{slug:'cheap',name:'Cheap'}]}]});
 const task={...original,threadId:'thread',threadMode:'continue',modelSelection:chatModel};
 transport=async(tag,payload)=>tag==='orchestration.launchThread'?{threadId:'routine-thread'}:{task:{...task,...payload}};
 await render(h(RoutineDetail,{bot,task,onBack(){},onEdit(){}}));
 await click(button('Use its own model…'));
 await act(async()=>modelRow('Cheap').click());
 const dialog=document.querySelector('[role="dialog"]');
 assert.ok(dialog,'the sheet stays open to ask');
 assert.match(dialog.textContent,/Move this routine to its own conversation\?/,'the confirmation is where the pick was made');
 assert.match(dialog.textContent,/Future runs answer in the routine’s own conversation\. Lab’s chat gets a one-line summary and keeps its model\./);
 assert.match(dialog.textContent,/Cheap/,'the step names the model as the picker does');
 assert.match(host.textContent,/Runs with the model of Lab’s chat/,'the current model is still the one shown until the move works');
 assert.equal(calls.some(c=>c.tag==='orchestration.launchThread'),false,'the move waits for the confirmation');
 await click(button('Move routine'));
 const launch=calls.find(c=>c.tag==='orchestration.launchThread');
 assert.deepEqual(launch.payload.modelSelection,{instanceId:'pi',model:'cheap',options:[]});
 assert.ok(launch.payload.threadId.startsWith('threebot-routine:'),'the conversation is marked as the routine\u2019s own');
 const saved=calls.find(c=>c.tag==='scheduledTasks.upsert');
 assert.equal(saved.payload.threadId,'routine-thread');
 assert.equal(document.querySelector('[role="dialog"]'),null,'the sheet closes when the move worked');
 assert.equal(useApp.getState().tasks.find(t=>t.id===task.id).threadId,'routine-thread');
});
test('a failed move keeps the sheet open with the pick and the error beside it',async()=>{
 const chatModel={instanceId:'pi',model:'chat-model',options:[]};
 useApp.setState({bots:{lab:{...bot,model:chatModel}},threads:{thread:{id:'thread',modelSelection:chatModel}},providers:[{instanceId:'pi',driver:'pi',displayName:'Pi',enabled:true,status:'ready',models:[{slug:'chat-model',name:'Chat model'},{slug:'cheap',name:'Cheap'}]}]});
 const task={...original,threadId:'thread',threadMode:'continue',modelSelection:chatModel};
 let attempts=0;
 transport=async(tag,payload)=>{if(tag==='orchestration.launchThread')return{threadId:'routine-thread'};if(tag==='scheduledTasks.upsert'){attempts++;if(attempts===1)throw new Error('T3 is busy');return{task:{...task,...payload}};}return{};};
 await render(h(RoutineDetail,{bot,task,onBack(){},onEdit(){}}));
 await click(button('Use its own model…'));
 await act(async()=>modelRow('Cheap').click());
 await click(button('Move routine'));
 const dialog=document.querySelector('[role="dialog"]');
 assert.ok(dialog,'a failed move does not close the sheet');
 const alert=dialog.querySelector('[role="alert"]');
 assert.ok(alert,'the error is announced where the action is');
 assert.match(alert.textContent,/T3 is busy/);
 assert.match(dialog.textContent,/Cheap/,'the pick survives the failure');
 assert.equal(button('Move routine')?.disabled,false,'the failed move can be retried');
 assert.ok(calls.some(c=>c.tag==='dispatch'&&c.payload.type==='thread.archive'),'the conversation it created is kept out of the way');
 await click(button('Move routine'));
 assert.equal(attempts,2);
 assert.equal(document.querySelector('[role="dialog"]'),null);
});
test('the pick goes back to the list without moving anything',async()=>{
 const chatModel={instanceId:'pi',model:'chat-model',options:[]};
 useApp.setState({bots:{lab:{...bot,model:chatModel}},threads:{thread:{id:'thread',modelSelection:chatModel}},providers:[{instanceId:'pi',driver:'pi',displayName:'Pi',enabled:true,status:'ready',models:[{slug:'chat-model',name:'Chat model'},{slug:'cheap',name:'Cheap'}]}]});
 const task={...original,threadId:'thread',threadMode:'continue',modelSelection:chatModel};
 await render(h(RoutineDetail,{bot,task,onBack(){},onEdit(){}}));
 await click(button('Use its own model…'));
 await act(async()=>modelRow('Cheap').click());
 await click(button('Back'));
 const dialog=document.querySelector('[role="dialog"]');
 assert.ok(dialog,'going back keeps the sheet open');
 assert.ok(modelRow('Cheap'),'the list is back to pick again');
 assert.equal(document.activeElement?.getAttribute('aria-label'),'Search models','focus returns to the list');
 assert.equal(calls.some(c=>c.tag==='scheduledTasks.upsert'||c.tag==='orchestration.launchThread'),false,'nothing was moved');
 await click(document.querySelector('.bot-modal-dismiss'));
 assert.match(host.textContent,/Runs with the model of Lab’s chat/,'the routine still runs on the chat model');
});
test('picking the model the chat already runs closes the sheet without asking',async()=>{
 const chatModel={instanceId:'pi',model:'chat-model',options:[]};
 useApp.setState({bots:{lab:{...bot,model:chatModel}},threads:{thread:{id:'thread',modelSelection:chatModel}},providers:[{instanceId:'pi',driver:'pi',displayName:'Pi',enabled:true,status:'ready',models:[{slug:'chat-model',name:'Chat model'},{slug:'cheap',name:'Cheap'}]}]});
 const task={...original,threadId:'thread',threadMode:'continue',modelSelection:chatModel};
 await render(h(RoutineDetail,{bot,task,onBack(){},onEdit(){}}));
 await click(button('Use its own model…'));
 await act(async()=>modelRow('Chat model').click());
 assert.equal(document.querySelector('[role="dialog"]'),null);
 assert.equal(calls.some(c=>c.tag==='scheduledTasks.upsert'||c.tag==='orchestration.launchThread'),false);
});
// T3 runs a bound routine on its conversation's model in both modes; the task's stored selection only seeds new threads.
const accounts=['account-1','account-2'].map((instanceId)=>({instanceId,driver:'claudeAgent',displayName:instanceId,enabled:true,status:'ready',models:[{slug:'big',name:'Big',capabilities:{optionDescriptors:[{id:'effort',type:'select',label:'Effort',options:[{id:'low',label:'Low'},{id:'high',label:'High',isDefault:true}]}]}},{slug:'cheap',name:'Cheap'}]}));
const savedNote=()=>host.querySelector('#routine-saved-model')?.textContent;
for(const {what,threadMode,name,shown,saved:savedAs,running,stored} of [
 {what:'another account of the same model',threadMode:'fresh_session',name:'Big',shown:'Big (2)',saved:'Big (1)',running:{instanceId:'account-2',model:'big',options:[{id:'effort',value:'high'}]},stored:{instanceId:'account-1',model:'big',options:[{id:'effort',value:'high'}]}},
 {what:'another model',threadMode:'continue',name:'Cheap',shown:'Cheap (1)',saved:'Big (1)',running:{instanceId:'account-1',model:'cheap'},stored:{instanceId:'account-1',model:'big'}},
 {what:'other options',threadMode:'fresh_session',name:'Big',shown:'Big (1)',saved:'Big (1) (High)',running:{instanceId:'account-1',model:'big',options:[{id:'effort',value:'low'}]},stored:{instanceId:'account-1',model:'big',options:[{id:'effort',value:'high'}]}},
 {what:'the text "true" for a true option',threadMode:'continue',name:'Cheap',shown:'Cheap (1)',saved:'Cheap (1) (thinking: true)',running:{instanceId:'account-1',model:'cheap',options:[{id:'thinking',value:true}]},stored:{instanceId:'account-1',model:'cheap',options:[{id:'thinking',value:'true'}]}},
 {what:'an account that is gone',threadMode:'fresh_session',name:'Big',shown:'Big (1)',saved:'big (account-9)',running:{instanceId:'account-1',model:'big'},stored:{instanceId:'account-9',model:'big'}},
]) test(`picking the shown model again saves it when the routine still stores ${what}`,async()=>{
 const task={...original,threadId:'routine',threadMode,modelSelection:stored};
 useApp.setState({threads:{routine:{id:'routine',modelSelection:running,latestRunId:'run-1'}},tasks:[structuredClone(task)],providers:accounts});
 transport=async(tag,payload)=>({task:{...task,...payload}});
 await render(h(LiveRoutine,{bot,task}));
 assert.ok(host.textContent.includes(`Runs on ${shown} in its own conversation`),'the model shown is the one that runs');
 assert.equal(savedNote(),`Saved model: ${savedAs}. Pick ${shown} again to update it.`);
 assert.match(document.querySelector('.model-trigger').getAttribute('aria-describedby'),/routine-saved-model/);
 await click(document.querySelector('.model-trigger'));
 assert.equal(modelRow(name).getAttribute('aria-checked'),'true');
 await act(async()=>modelRow(name).click());
 assert.deepEqual(calls.map(c=>c.tag),['scheduledTasks.upsert'],'the conversation already runs it, so only the routine is saved');
 const saved=calls[0].payload;
 assert.deepEqual(saved.modelSelection,running);assert.equal(saved.id,task.id);assert.equal(saved.threadId,'routine');assert.equal(saved.threadMode,threadMode);
 assert.deepEqual(useApp.getState().tasks.find(t=>t.id===task.id).modelSelection,running);
 assert.equal(savedNote(),undefined,'nothing extra once both agree');
 await act(async()=>modelRow(name).click());
 assert.equal(calls.length,1,'once both agree, picking it again changes nothing');
});
for(const [state,extra] of Object.entries({disabled:{enabled:false,status:'disabled'},'signed-out':{status:'ready',auth:{status:'unauthenticated'}}})) for(const place of ['own conversation','chat']) test(`picking the shown model again on a ${state} account saves nothing (${place})`,async()=>{
 const running={instanceId:'account-2',model:'big',options:[]};const threadId=place==='chat'?'thread':'routine';
 const task={...original,threadId,threadMode:'fresh_session',modelSelection:{instanceId:'account-1',model:'big',options:[]}};
 const list=accounts.map((p)=>p.instanceId==='account-2'?{...p,...extra}:p);
 useApp.setState({threads:{[threadId]:{id:threadId,modelSelection:running,latestRunId:'run-1'}},tasks:[structuredClone(task)],providers:list,allProviders:list});
 try{
  await render(h(LiveRoutine,{bot,task}));
  assert.equal(savedNote(),'Saved model: Big (1).','the difference shows, without offering a pick that cannot work');
  await click(place==='chat'?button('Use its own model…'):document.querySelector('.model-trigger'));
  const row=[...document.querySelectorAll('.model-row')].find((el)=>el.getAttribute('aria-checked')==='true');
  assert.equal(row.getAttribute('data-instance-id'),'account-2');assert.equal(row.getAttribute('aria-disabled'),'true');
  await click(row);
  assert.deepEqual(calls.map(c=>c.tag).filter(tag=>tag==='dispatch'||tag==='scheduledTasks.upsert'||tag==='orchestration.launchThread'),[]);
 }finally{useApp.setState({allProviders:[]});}
});
test('until the chat has loaded, its fallback model is neither compared nor saved',async()=>{
 const fallback={instanceId:'account-1',model:'cheap',options:[]};const stored={instanceId:'account-1',model:'big',options:[]};
 const task={...original,threadId:'thread',threadMode:'fresh_session',modelSelection:stored};
 useApp.setState({bots:{lab:{...bot,model:fallback}},threads:{},projects:{project:{id:'project',defaultModelSelection:fallback}},tasks:[structuredClone(task)],providers:accounts});
 try{
  await render(h(LiveRoutine,{bot:{...bot,model:fallback},task}));
  assert.equal(savedNote(),undefined);
  await click(button('Use its own model…'));
  assert.doesNotMatch(document.querySelector('[role="dialog"]').textContent,/Saved model/);
  assert.equal(modelRow('Cheap').getAttribute('aria-checked'),'true','the fallback is what the row shows');
  await act(async()=>modelRow('Cheap').click());
  assert.deepEqual(calls,[],'the fallback never replaces the stored model');
  await act(async()=>useApp.setState({threads:{thread:{id:'thread',modelSelection:stored}}}));
  assert.equal(savedNote(),undefined,'the chat runs what is stored');
  await act(async()=>useApp.setState({threads:{thread:{id:'thread',modelSelection:{...stored,instanceId:'account-2'}}}}));
  assert.equal(savedNote(),'Saved model: Big (1). Pick Big (2) again to update it.');
 }finally{useApp.setState({projects:{}});}
});
test('until its own conversation has loaded, a routine shows its stored model and nothing to update',async()=>{
 const task={...original,threadId:'routine',threadMode:'continue',modelSelection:{instanceId:'account-1',model:'big',options:[]}};
 useApp.setState({threads:{},tasks:[structuredClone(task)],providers:accounts});
 await render(h(LiveRoutine,{bot,task}));
 assert.equal(savedNote(),undefined);
 await click(document.querySelector('.model-trigger'));
 await act(async()=>modelRow('Big').click());
 assert.deepEqual(calls,[]);
});
test('a running model hidden from the picker is not offered as a pick',async()=>{
 const task={...original,threadId:'routine',threadMode:'continue',modelSelection:{instanceId:'account-1',model:'big',options:[]}};
 const preferences=useApp.getState().providerModelPreferences;
 useApp.setState({threads:{routine:{id:'routine',modelSelection:{instanceId:'account-1',model:'cheap',options:[]},latestRunId:'run-1'}},tasks:[structuredClone(task)],providers:accounts,providerModelPreferences:{'account-1':{hiddenModels:['cheap'],modelOrder:[]}}});
 try{
  await render(h(LiveRoutine,{bot,task}));
  assert.equal(savedNote(),'Saved model: Big (1).');
  await click(document.querySelector('.model-trigger'));
  assert.equal(modelRow('Cheap'),undefined,'the picker does not list it');
 }finally{useApp.setState({providerModelPreferences:preferences});}
});
test('a model listed without a name is called by its slug',()=>{
 const nameless=[{instanceId:'pi',driver:'pi',displayName:'Pi',enabled:true,status:'ready',models:[{slug:'big',name:''}]}];
 assert.equal(modelWithDetail({instanceId:'pi',model:'big'},nameless,false),'big');
 assert.equal(modelWithDetail({instanceId:'pi',model:'big',options:[{id:'effort',value:'high'}]},nameless,true),'big (effort: high)');
});
test('a stored option of another type is not the chat model',async()=>{
 const chatModel={instanceId:'pi',model:'big',options:[{id:'thinking',value:true}]};
 useApp.setState({bots:{lab:{...bot,model:chatModel}},threads:{thread:{id:'thread',modelSelection:chatModel}}});
 transport=async(tag,payload)=>tag==='orchestration.launchThread'?{threadId:'routine-thread'}:{task:{...original,...payload}};
 const task={...original,threadId:'thread',threadMode:'continue',modelSelection:chatModel};
 assert.equal(await r.setRoutineModel(task,bot,structuredClone(chatModel)),null);
 assert.equal((await r.setRoutineModel(task,bot,{...chatModel,options:[{id:'thinking',value:'true'}]})).threadId,'routine-thread');
});
test('picking the chat model for a chat routine saves a stored selection that fell behind, without moving it',async()=>{
 const chatModel={instanceId:'account-2',model:'big',options:[]};
 const task={...original,threadId:'thread',threadMode:'fresh_session',modelSelection:{instanceId:'account-1',model:'big',options:[]}};
 useApp.setState({bots:{lab:{...bot,model:chatModel}},threads:{thread:{id:'thread',modelSelection:chatModel}},tasks:[structuredClone(task)],providers:accounts});
 transport=async(tag,payload)=>({task:{...task,...payload}});
 await render(h(LiveRoutine,{bot,task}));
 const note='Saved model: Big (1). Pick Big (2) again to update it.';
 assert.equal(savedNote(),note);
 await click(button('Use its own model…'));
 assert.ok(document.querySelector('[role="dialog"]').textContent.includes(note),'the sheet says it where the pick is made');
 await act(async()=>modelRow('Big').click());
 assert.equal(document.querySelector('[role="dialog"]'),null,'nothing moves, so there is nothing to confirm');
 assert.deepEqual(calls.map(c=>c.tag),['scheduledTasks.upsert']);
 assert.deepEqual(calls[0].payload.modelSelection,chatModel);assert.equal(calls[0].payload.threadId,'thread');assert.equal(calls[0].payload.threadMode,'fresh_session');
 assert.equal(savedNote(),undefined);
});
test('a run that starts while the move is being confirmed holds the move until it finishes',async()=>{
 const chatModel={instanceId:'pi',model:'chat-model',options:[]};
 const task={...original,threadId:'thread',threadMode:'continue',modelSelection:chatModel};
 useApp.setState({bots:{lab:{...bot,model:chatModel}},threads:{thread:{id:'thread',modelSelection:chatModel}},tasks:[structuredClone(task)],providers:[{instanceId:'pi',driver:'pi',displayName:'Pi',enabled:true,status:'ready',models:[{slug:'chat-model',name:'Chat model'},{slug:'cheap',name:'Cheap'}]}]});
 transport=async(tag,payload)=>tag==='orchestration.launchThread'?{threadId:'routine-thread'}:{task:{...task,...payload}};
 await render(h(LiveRoutine,{bot,task}));
 await click(button('Use its own model…'));
 await act(async()=>modelRow('Cheap').click());
 await act(async()=>useApp.setState({tasks:[{...structuredClone(task),lastRunStatus:'running'}]}));
 const dialog=document.querySelector('[role="dialog"]');
 assert.match(dialog.textContent,/A run is in progress/,'the sheet says why the move waits');
 assert.match(dialog.textContent,/Cheap/,'the pick is kept');
 assert.equal(button('Move routine')?.disabled,true);
 await act(async()=>useApp.setState({tasks:[{...structuredClone(task),lastRunStatus:'succeeded'}]}));
 assert.equal(button('Move routine')?.disabled,false,'the move is available again once the run ends');
 assert.equal(calls.some(c=>c.tag==='orchestration.launchThread'),false);
});
test('dismissing the sheet is ignored while moving a routine is in flight',async()=>{
 const chatModel={instanceId:'pi',model:'chat-model',options:[]};
 const task={...original,threadId:'thread',threadMode:'continue',modelSelection:chatModel};
 useApp.setState({bots:{lab:{...bot,model:chatModel}},threads:{thread:{id:'thread',modelSelection:chatModel}},tasks:[structuredClone(task)],providers:[{instanceId:'pi',driver:'pi',displayName:'Pi',enabled:true,status:'ready',models:[{slug:'chat-model',name:'Chat model'},{slug:'cheap',name:'Cheap'}]}]});
 let finishMove:()=>void=()=>{};
 transport=async(tag,payload)=>{
  if(tag==='orchestration.launchThread'){await new Promise<void>(r=>{finishMove=r;});return {threadId:'routine-thread'};}
  if(tag==='scheduledTasks.upsert')return {task:{...task,...payload}};
  return {};
 };
 await render(h(LiveRoutine,{bot,task}));
 await click(button('Use its own model…'));
 await act(async()=>modelRow('Cheap').click());
 await click(button('Move routine'));
 await click(document.querySelector('.bot-modal-dismiss'));
 assert.ok(document.querySelector('[role="dialog"]'),'sheet stays open while the move is saving');
 await act(async()=>{finishMove();await new Promise(r=>setTimeout(r,0));});
 assert.equal(document.querySelector('[role="dialog"]'),null,'sheet closes once the move succeeds');
});
test('a routine with its own conversation changes that model and can move back to the chat',async()=>{ const chatModel={instanceId:'pi',model:'chat-model',options:[]};const own={instanceId:'pi',model:'cheap',options:[]};
 const task={...original,threadId:'routine',threadMode:'continue',modelSelection:own,runCount:2,lastRunAt:'2026-11-19T03:30:00Z',lastRunStatus:'succeeded'};
 useApp.setState({bots:{lab:{...bot,model:chatModel}},threads:{thread:{id:'thread',modelSelection:chatModel},routine:{id:'routine',modelSelection:own,latestRunId:'run-1'}},tasks:[structuredClone(task)],providers:[]});
 transport=async(tag,payload)=>({task:{...task,...payload}});
 await render(h(LiveRoutine,{bot,task}));
 assert.match(host.textContent,/Runs on cheap in its own conversation/);
 assert.match(host.textContent,/Open conversation/);
 await click(button('Move it back to the chat'));
 assert.match(host.textContent,/Move it back to Lab’s chat\?/);
 await click(button('Move it back'));
 const saved=calls.find(c=>c.tag==='scheduledTasks.upsert');
 assert.equal(saved.payload.threadId,'thread');assert.equal(saved.payload.threadMode,'continue');
 await act(async()=>{await new Promise(resolve=>setTimeout(resolve,30));});
 assert.match(host.querySelector('[role="status"][aria-live="polite"]').textContent,/Back in the chat/);
 assert.equal(document.activeElement?.textContent?.trim(),'Use its own model…','focus returns to the action that reappears');
});
test('a conversation the routine was just moved to offers nothing to open until it runs',async()=>{
 const own={instanceId:'pi',model:'cheap',options:[]};
 // runCount counts the runs it had in the chat; the new conversation is still empty.
 const task={...original,threadId:'routine',threadMode:'continue',modelSelection:own,runCount:2,lastRunAt:'2026-11-19T03:30:00Z',lastRunStatus:'succeeded'};
 useApp.setState({threads:{thread:{id:'thread',modelSelection:model},routine:{id:'routine',modelSelection:own,latestRunId:null}},providers:[]});
 await render(h(RoutineDetail,{bot,task,onBack(){},onEdit(){}}));
 assert.match(host.textContent,/Nothing there until the first run/);
 assert.equal(button('Open conversation'),undefined);
});
test('a failed model change for the routine’s own conversation reports it beside the control',async()=>{
 const chatModel={instanceId:'pi',model:'chat-model',options:[]};const own={instanceId:'pi',model:'cheap',options:[]};
 const task={...original,threadId:'routine',threadMode:'continue',modelSelection:own,runCount:2,lastRunAt:'2026-11-19T03:30:00Z',lastRunStatus:'succeeded'};
 useApp.setState({bots:{lab:{...bot,model:chatModel}},threads:{thread:{id:'thread',modelSelection:chatModel},routine:{id:'routine',modelSelection:own,latestRunId:'run-1'}},tasks:[structuredClone(task)],providers:[{instanceId:'pi',driver:'pi',displayName:'Pi',enabled:true,status:'ready',models:[{slug:'chat-model',name:'Chat model'},{slug:'cheap',name:'Cheap'}]}]});
 transport=async(tag)=>{if(tag==='scheduledTasks.upsert')throw new Error('T3 is busy');return {};};
 await render(h(LiveRoutine,{bot,task}));
 await click(document.querySelector('.model-trigger'));
 await act(async()=>modelRow('Chat model').click());
 const alert=document.querySelector('[role="alert"]');
 assert.ok(alert,'the failure is reported');
 assert.match(alert.textContent,/T3 is busy/);
 assert.ok(alert.closest('[aria-label="Where it runs"]'),'the error sits beside the control that can retry it, not at the top of the page');
 assert.equal(calls.filter(c=>c.tag==='scheduledTasks.upsert').length,1);
});
const R='threebot-routine:';
const own=(id,extra={})=>({id,title:'Check example',status:'completed',latestRunId:`${id}-run`,latestRunCompletedAt:'2026-11-19T03:31:00Z',pendingRuntimeRequest:null,archivedAt:null,lineage:{parentThreadId:null,relationshipToParent:null,rootThreadId:id},...extra});
test('the routine report tag is per routine and deep-links to its exact conversation',()=>{
 assert.equal(r.routineTag('task-1'),'routine:task-1');
 assert.deepEqual(r.routineTarget('lab','task-1','own-thread'),{tag:'routine:task-1',url:'/?bot=lab&thread=own-thread'});
});
test('a routine in its own conversation reports one line with time and the last text',async()=>{
 const task={...original,threadId:R+'a',threadMode:'continue',runCount:2,lastRunAt:'2026-11-19T03:30:00Z',lastRunStatus:'succeeded'};
 const threads={[R+'a']:own(R+'a'),[R+'empty']:own(R+'empty')};
 transport=async(tag)=>tag==='orchestration.getThreadProjection'?{messages:[{id:'message-1',runId:'run-1',scheduledTaskId:task.id}],runs:[{id:'run-1',status:'completed',completedAt:'2026-11-19T03:30:30Z'}],turnItems:[{type:'assistant_message',runId:'run-1',text:'Tidied three lines.\n\nDetails.'}]}:{};
 const reports=await r.readRoutineReports(bot,[task],threads);
 assert.deepEqual(reports,[{id:task.id,at:'2026-11-19T03:30:30Z',title:task.title,summary:'Tidied three lines.',threadId:R+'a',state:'finished',bot:'lab'}]);
 assert.equal((await r.readRoutineReports(bot,[{...task,threadId:'thread'}],{...threads,thread:own('thread')})).length,0,'a routine in the chat leaves no line');
 transport=async()=>({messages:[{id:'message-2',runId:'run-2',scheduledTaskId:'routine-empty'}],runs:[{id:'run-2',status:'completed'}],turnItems:[]});
 const empty=await r.readRoutineReports(bot,[{...task,id:'routine-empty',threadId:R+'empty'}],threads);
 assert.equal(empty[0].summary,'The run finished without a written report.','a run without text does not borrow another reply');
});
test('the line follows the run in its conversation, not only T3\u2019s dispatch record',async()=>{
 // T3 records "succeeded" as soon as the prompt is sent; the reply lands later in the thread.
 const id=R+'live';
 const task={...original,id:'routine-live',threadId:id,threadMode:'continue',runCount:3,lastRunAt:'2026-11-20T03:30:00Z',lastRunStatus:'succeeded'};
 let text='Yesterday\u2019s report.', status='running';
 transport=async(tag)=>tag==='orchestration.getThreadProjection'?{messages:[{id:'message-live',runId:'run-3',scheduledTaskId:task.id}],runs:[{id:'run-3',status,completedAt:status==='running'?null:'2026-11-20T03:31:00Z'}],turnItems:[{type:'assistant_message',runId:'run-3',text}]}:{};
 const running={[id]:own(id,{status:'running',latestRunId:'run-3',latestRunCompletedAt:null})};
 assert.equal((await r.readRoutineReports(bot,[task],running))[0].summary,'Running now, in its conversation.');
 text='Today\u2019s report.'; status='completed';
 const done={[id]:own(id,{status:'completed',latestRunId:'run-3',latestRunCompletedAt:'2026-11-20T03:31:00Z'})};
 assert.notEqual(r.reportKey(task,running[id]),r.reportKey(task,done[id]),'the reply landing is a new key');
 assert.equal((await r.readRoutineReports(bot,[task],done))[0].summary,'Today\u2019s report.');
 status='waiting';
 const asking={[id]:own(id,{status:'running',latestRunId:'run-3',latestRunCompletedAt:null,pendingRuntimeRequest:{id:'req',kind:'approval',blocking:true}})};
 assert.equal((await r.readRoutineReports(bot,[task],asking))[0].summary,'Waiting for you in its conversation.');
 status='failed';
 const failed=await r.readRoutineReports(bot,[task],{[id]:own(id,{status:'failed',latestRunId:'run-3',latestRunCompletedAt:'2026-11-20T03:32:00Z'})});
 assert.deepEqual([failed[0].state,failed[0].summary],['failed','The run failed. Open the conversation for details.']);
});
test('a manual-only conversation in a routine thread leaves no routine line',async()=>{
 const id=R+'manual-only';
 const task={...original,id:'routine-manual-only',threadId:id,threadMode:'continue',runCount:1,lastRunAt:'2026-11-19T03:30:00Z',lastRunStatus:'succeeded'};
 transport=async(tag)=>tag==='orchestration.getThreadProjection'?{messages:[{id:'manual',runId:'manual-run',scheduledTaskId:null}],runs:[{id:'manual-run',status:'completed',requestedAt:'2026-11-19T03:30:00Z',completedAt:'2026-11-19T03:30:20Z'}],turnItems:[{type:'assistant_message',runId:'manual-run',text:'Manual reply.'}]}:{};
 assert.deepEqual(await r.readRoutineReports(bot,[task],{[id]:own(id,{status:'completed',latestRunId:'manual-run'})}),[],'a conversation without a routine message is not a routine result');
});
test('a manual turn in a routine thread is never reported as the routine running or waiting',async()=>{
 const id=R+'manual';
 const task={...original,id:'routine-manual',threadId:id,threadMode:'continue',runCount:2,lastRunAt:'2026-11-19T03:30:00Z',lastRunStatus:'succeeded'};
 transport=async(tag)=>tag==='orchestration.getThreadProjection'?{
  messages:[{id:'routine-message',runId:'routine-run',scheduledTaskId:task.id},{id:'manual-message',runId:'manual-run',scheduledTaskId:null}],
  runs:[{id:'routine-run',status:'completed',requestedAt:'2026-11-19T03:30:00Z',completedAt:'2026-11-19T03:30:20Z'},{id:'manual-run',status:'waiting',requestedAt:'2026-11-19T04:00:00Z'}],
  turnItems:[{type:'assistant_message',runId:'routine-run',text:'Routine report.'},{type:'assistant_message',runId:'manual-run',text:'Manual reply.'}]}:{};
 const waiting={[id]:own(id,{status:'waiting',latestRunId:'manual-run',latestRunCompletedAt:null,pendingRuntimeRequest:{id:'req',kind:'approval',blocking:true}})};
 assert.deepEqual(await r.readRoutineReports(bot,[task],waiting),[],'a manual wait must not show as the routine waiting');
 const running={[id]:own(id,{status:'running',latestRunId:'manual-run',latestRunCompletedAt:null})};
 assert.deepEqual(await r.readRoutineReports(bot,[task],running),[],'a manual run must not show as the routine running');
 // A manual run after the routine's own completed run does not erase the routine's last report.
 transport=async(tag)=>tag==='orchestration.getThreadProjection'?{
  messages:[{id:'routine-message',runId:'routine-run',scheduledTaskId:task.id},{id:'manual-message',runId:'manual-run',scheduledTaskId:null}],
  runs:[{id:'routine-run',status:'completed',requestedAt:'2026-11-19T03:30:00Z',completedAt:'2026-11-19T03:30:20Z'},{id:'manual-run',status:'completed',requestedAt:'2026-11-19T04:00:00Z',completedAt:'2026-11-19T04:00:20Z'}],
  turnItems:[{type:'assistant_message',runId:'routine-run',text:'Routine report.'},{type:'assistant_message',runId:'manual-run',text:'Manual reply.'}]}:{};
 const report=(await r.readRoutineReports(bot,[task],{[id]:own(id,{status:'completed',latestRunId:'manual-run',latestRunCompletedAt:'2026-11-19T04:00:20Z'})}))[0];
 assert.deepEqual([report.state,report.summary],['finished','Routine report.'],'the completed routine keeps its own text and state');
});
test('the line is the routine\u2019s own run, not a reply the user got there by chatting',async()=>{
 const id=R+'chatty';
 const task={...original,id:'routine-chatty',threadId:id,threadMode:'continue',runCount:1,lastRunAt:'2026-11-19T03:30:00Z',lastRunStatus:'succeeded'};
 transport=async(tag)=>tag==='orchestration.getThreadProjection'?{
  messages:[{id:'m1',runId:'r1',scheduledTaskId:task.id},{id:'m2',runId:'r2',scheduledTaskId:null}],
  turnItems:[{type:'assistant_message',runId:'r1',text:'The routine\u2019s report.'},{type:'assistant_message',runId:'r2',text:'A reply to the user.'}]}:{};
 assert.equal((await r.readRoutineReports(bot,[task],{[id]:own(id)}))[0].summary,'The routine\u2019s report.');
 assert.equal((await r.readRoutineReports(bot,[task],{[id]:own(id)}))[0].state,'finished');
});
test('Details promises a line in the chat only where one will appear',async()=>{
 const own2={instanceId:'pi',model:'cheap',options:[]};
 const task={...original,threadId:'room',threadMode:'continue',modelSelection:own2,runCount:2,lastRunAt:'2026-11-19T03:30:00Z',lastRunStatus:'succeeded'};
 useApp.setState({threads:{thread:{id:'thread',modelSelection:model},room:{id:'room',modelSelection:own2,latestRunId:'run-1'},[R+'b']:{id:R+'b',modelSelection:own2,latestRunId:'run-1'}},providers:[]});
 await render(h(RoutineDetail,{bot,task,onBack(){},onEdit(){}}));
 assert.match(host.textContent,/one-line summary/,'a routine bound to another conversation reports there');
 await render(h(RoutineDetail,{bot,task:{...task,threadId:R+'b'},onBack(){},onEdit(){}}));
 assert.match(host.textContent,/chat gets a one-line summary/);
 useApp.setState({threads:{...useApp.getState().threads,[R+'b']:{id:R+'b',modelSelection:own2,latestRunId:'run-1',archivedAt:'2026-11-20T00:00:00Z'}}});
 await render(h(RoutineDetail,{bot,task:{...task,threadId:R+'b'},onBack(){},onEdit(){}}));
 assert.doesNotMatch(host.textContent,/one-line summary/,'an archived conversation leaves no line either');
 await render(h(RoutineDetail,{bot,task:{...task,threadId:null,threadMode:'new_thread',runCount:0},onBack(){},onEdit(){}}));
 assert.doesNotMatch(host.textContent,/one-line summary/,'a thread per run leaves no line before it has run');
 await render(h(RoutineDetail,{bot,task:{...task,threadId:null,threadMode:'new_thread',runCount:2},onBack(){},onEdit(){}}));
 assert.match(host.textContent,/one-line summary/,'a thread per run reports once it has run');
});
test('only a routine owned by this Bot, in a conversation that has run, leaves a line in this chat',async()=>{
 const task={...original,threadId:R+'a',threadMode:'continue',runCount:2,lastRunAt:'2026-11-19T03:30:00Z',lastRunStatus:'succeeded'};
 const threads={[R+'a']:own(R+'a')};
 assert.deepEqual(r.ownConversationRoutines(bot,[task],threads).map(t=>t.threadId),[R+'a'],'its own routine reports');
 assert.deepEqual(r.ownConversationRoutines(bot,[{...task,projectId:'someone-else'}],threads),[],'a routine of another project is not this Bot\u2019s');
 assert.deepEqual(r.ownConversationRoutines({...bot,projectId:null},[task],threads),[],'a Bot with no project owns no routine');
 assert.deepEqual(r.ownConversationRoutines(bot,[task],{}),[],'an unknown thread leaves no line');
 assert.deepEqual(r.ownConversationRoutines(bot,[task],{[R+'a']:own(R+'a',{archivedAt:'2026-11-19T04:00:00Z'})}),[],'an archived conversation leaves no line');
 // Just moved: the run T3 recorded happened in the chat, not in the new conversation.
 assert.deepEqual(r.ownConversationRoutines(bot,[task],{[R+'a']:own(R+'a',{latestRunId:null,status:'idle'})}),[],'a conversation that has not run yet leaves no line');
 // A routine bound to another conversation still reports there: a prefix is not what makes it the routine's.
 assert.deepEqual(r.ownConversationRoutines(bot,[{...task,threadId:'room'}],{room:own('room',{title:'#general'})}).map(t=>t.threadId),['room'],'another bound conversation is its own');
 assert.deepEqual(r.ownConversationRoutines({...bot,memoryTidyRoutineId:task.id},[{...task,threadId:'tidy'}],{tidy:own('tidy',{title:'Renamed'})}).map(t=>t.id),[task.id],'the memory tidy\u2019s conversation always counts');
});
test('an adopted project with one Bot does not own user or room routines without explicit evidence',()=>{
 const adopted={...bot,slug:'adopted',name:'Adopted',projectId:'user-repo',mainThreadId:'adopted-main',adopted:true,memoryTidyRoutineId:'tidy-task'};
 const task={...original,id:'user-routine',projectId:'user-repo',threadId:'user-thread',threadMode:'continue'};
 assert.equal(r.routineOwner(task,[adopted],{}).kind,'ambiguous','a user thread in an adopted project is not proof');
 assert.equal(r.routineOwner({...task,threadId:'room-thread'},[adopted],{}).kind,'ambiguous','a room thread in an adopted project is not proof');
 assert.equal(r.routineOwner({...task,threadId:null,threadMode:'new_thread'},[adopted],{}).kind,'ambiguous','a new thread in an adopted project is not proof');
 assert.equal(r.routineOwner({...task,threadId:'adopted-main'},[adopted],{}).kind,'bot','the Bot main thread is proof');
 assert.equal(r.routineOwner({...task,threadId:'tidy-thread',id:'tidy-task'},[adopted],{}).kind,'bot','the tidy routine link is proof');
 assert.equal(r.routineOwner(task,[adopted],{[task.id]:{bot:'adopted'}}).kind,'bot','an explicit link resolves it');
 assert.deepEqual(r.ownConversationRoutines(adopted,[{...task,runCount:1,lastRunAt:'2026-11-19T03:30:00Z'}],{'user-thread':own('user-thread')},[adopted],{}),[],'no chat line without evidence');
});
test('a shared project is ambiguous until a routine is linked, and a Bot\u2019s own chat wins over a stale link',()=>{
 const other={...bot,slug:'other',name:'Other',mainThreadId:'other-thread'};
 const task={...original,threadId:R+'shared',threadMode:'continue',runCount:1,lastRunAt:'2026-11-19T03:30:00Z',lastRunStatus:'succeeded'};
 const threads={[R+'shared']:own(R+'shared')};
 assert.equal(r.routineOwner(task,[bot,other],{}).kind,'ambiguous');
 assert.deepEqual(r.ownConversationRoutines(bot,[task],threads,[bot,other],{}),[],'an ambiguous routine is nobody\u2019s');
 assert.deepEqual(r.ownConversationRoutines(bot,[task],threads,[bot,other],{[task.id]:{bot:'lab'}}).map(t=>t.id),[task.id],'the link resolves it');
 assert.deepEqual(r.ownConversationRoutines(other,[task],threads,[bot,other],{[task.id]:{bot:'lab'}}),[],'and only for the linked Bot');
 const chatTask={...task,id:'chat-task',threadId:bot.mainThreadId};
 assert.deepEqual(r.routineOwner(chatTask,[bot,other],{['chat-task']:{bot:'other'}}),{kind:'bot',bot},'the chat is proof, not the link');
});
test('a new run never borrows the previous conversation while history catches up',async()=>{
 const task={...original,id:'routine-lag',threadId:null,threadMode:'new_thread',runCount:2,lastRunAt:'2026-11-20T03:30:00Z',lastRunStatus:'succeeded'};
 globalThis.fetch=async()=>new Response(JSON.stringify({rows:[{id:'execution:old:run-old',taskId:task.id,at:'2026-11-19T03:30:00Z',status:'completed',trigger:'scheduled',threadId:'old-thread',runId:'run-old',source:'execution'}],observingSince:'2026-11-01T00:00:00Z',incomplete:true,observing:true}),{status:200,headers:{'content-type':'application/json'}});
 transport=async(tag)=>tag==='orchestration.getThreadProjection'?{messages:[{id:'old-message',runId:'run-old',scheduledTaskId:task.id}],runs:[{id:'run-old',status:'completed',completedAt:'2026-11-19T03:30:20Z'}],turnItems:[{type:'assistant_message',runId:'run-old',text:'Old report.'}]}:{};
 const first=await r.readRoutineReports(bot,[task],{'old-thread':own('old-thread',{latestRunId:'run-old'})});
 assert.deepEqual(first.map((item)=>[item.threadId,item.summary]),[[null,'A run was dispatched, but its conversation could not be found.']],'the old run must not be linked to the new dispatch');
 // History catches up with the new execution: the next read must use it, not the old row or a cached null.
 globalThis.fetch=async()=>new Response(JSON.stringify({rows:[{id:'execution:new:run-new',taskId:task.id,at:'2026-11-20T03:30:01Z',status:'completed',trigger:'scheduled',threadId:'new-thread',runId:'run-new',source:'execution'}],observingSince:'2026-11-01T00:00:00Z',incomplete:true,observing:true}),{status:200,headers:{'content-type':'application/json'}});
 transport=async(tag)=>tag==='orchestration.getThreadProjection'?{messages:[{id:'new-message',runId:'run-new',scheduledTaskId:task.id}],runs:[{id:'run-new',status:'completed',completedAt:'2026-11-20T03:30:20Z'}],turnItems:[{type:'assistant_message',runId:'run-new',text:'New report.'}]}:{};
 const second=await r.readRoutineReports(bot,[task],{'new-thread':own('new-thread',{latestRunId:'run-new'})});
 assert.deepEqual(second.map((item)=>[item.threadId,item.summary]),[['new-thread','New report.']],'a late history row updates the line');
 globalThis.fetch=async()=>new Response('{}',{status:404});
});
test('a missing history row is retried instead of cached as a permanent null',async()=>{
 const task={...original,id:'routine-retry-null',threadId:null,threadMode:'new_thread',runCount:1,lastRunAt:'2026-11-20T03:30:00Z',lastRunStatus:'succeeded'};
 globalThis.fetch=async()=>new Response(JSON.stringify({rows:[],observingSince:'2026-11-01T00:00:00Z',incomplete:true,observing:true}),{status:200,headers:{'content-type':'application/json'}});
 const first=await r.readRoutineReports(bot,[task],{});
 assert.deepEqual(first.map((item)=>[item.threadId,item.state]),[[null,'unavailable']]);
 globalThis.fetch=async()=>new Response(JSON.stringify({rows:[{id:'execution:new:run-new',taskId:task.id,at:'2026-11-20T03:30:01Z',status:'completed',trigger:'scheduled',threadId:'new-thread',runId:'run-new',source:'execution'}],observingSince:'2026-11-01T00:00:00Z',incomplete:true,observing:true}),{status:200,headers:{'content-type':'application/json'}});
 transport=async(tag)=>tag==='orchestration.getThreadProjection'?{messages:[{id:'new-message',runId:'run-new',scheduledTaskId:task.id}],runs:[{id:'run-new',status:'completed',completedAt:'2026-11-20T03:30:20Z'}],turnItems:[{type:'assistant_message',runId:'run-new',text:'New report.'}]}:{};
 const second=await r.readRoutineReports(bot,[task],{'new-thread':own('new-thread',{latestRunId:'run-new'})});
 assert.deepEqual(second.map((item)=>[item.threadId,item.summary]),[['new-thread','New report.']],'the null must not be permanent');
 globalThis.fetch=async()=>new Response('{}',{status:404});
});
test('a new-thread routine resolves its conversation through the gateway\u2019s bounded history',async()=>{
 const task={...original,id:'routine-new',threadId:null,threadMode:'new_thread',runCount:1,lastRunAt:'2026-11-19T03:30:00Z',lastRunStatus:'succeeded'};
 const thread=own('new-run',{latestRunId:'run-new'});
 globalThis.fetch=async(url)=>{ if(String(url).startsWith('/api/routine-history')) return new Response(JSON.stringify({rows:[{id:'execution:new-run:run-new',taskId:task.id,at:'2026-11-19T03:30:00Z',status:'completed',trigger:'scheduled',threadId:'new-run',runId:'run-new',source:'execution'}],observingSince:'2026-11-01T00:00:00Z',incomplete:true,observing:true}),{status:200,headers:{'content-type':'application/json'}}); return new Response('{}',{status:404}); };
 transport=async(tag)=>tag==='orchestration.getThreadProjection'?{messages:[{id:'message-new',runId:'run-new',scheduledTaskId:task.id}],runs:[{id:'run-new',status:'completed',completedAt:'2026-11-19T03:30:20Z'}],turnItems:[{type:'assistant_message',runId:'run-new',text:'Fresh report.'}]}:{};
 const reports=await r.readRoutineReports(bot,[task],{'new-run':thread});
 assert.deepEqual(reports.map((item)=>[item.threadId,item.summary,item.state]),[['new-run','Fresh report.','finished']]);
 globalThis.fetch=async()=>new Response('{}',{status:404});
 const missing=await r.readRoutineReports(bot,[{...task,id:'routine-new-missing'}],{'new-run':thread});
 assert.deepEqual(missing.map((item)=>[item.threadId,item.state]),[[null,'unavailable']],'a run with no findable conversation still leaves an honest line');
});
test('the routine detail saves each notification choice, keeps it on failure and explains a muted Bot',async()=>{
 const own2={instanceId:'pi',model:'cheap',options:[]};
 const task={...original,threadId:'own-thread',threadMode:'continue',modelSelection:own2,runCount:1,lastRunAt:'2026-11-19T03:30:00Z',lastRunStatus:'succeeded'};
 useApp.setState({threads:{'own-thread':{id:'own-thread',modelSelection:own2,latestRunId:'run-1'}},routineAlerts:{}});
 const puts=[];
 globalThis.fetch=async(url,init)=>{ if(String(url).startsWith('/api/routine-alerts/')&&init?.method==='PUT'){ const body=JSON.parse(String(init.body)); puts.push([String(url),body]); if(body.alerts?.failed===true) return new Response(JSON.stringify({error:'Couldn’t save'}),{status:500,headers:{'content-type':'application/json'}}); return new Response(JSON.stringify({task:{...body,alerts:{...(body.alerts??{})}}}),{status:200,headers:{'content-type':'application/json'}}); } if(String(url).startsWith('/api/routine-history')) return new Response(JSON.stringify({rows:[],observingSince:'2026-11-01T00:00:00Z',incomplete:true,observing:true}),{status:200,headers:{'content-type':'application/json'}}); return new Response('{}',{status:404}); };
 await render(h(RoutineDetail,{bot,task,onBack(){},onEdit(){}}));
 assert.match(host.textContent,/Its runs happen in their own conversation/);
 await click(document.querySelector('[aria-label="Routine notifications: Finished"]'));
 assert.deepEqual(puts.at(-1)[1],{alerts:{finished:true}});
 assert.equal(useApp.getState().routineAlerts[task.id].alerts.finished,true);
 await click(document.querySelector('[aria-label="Routine notifications: Failed"]'));
 assert.match(host.textContent,/Couldn’t save/);
 assert.equal(useApp.getState().routineAlerts[task.id].alerts.failed,undefined,'a failed save keeps the old choice');
 await render(h(RoutineDetail,{bot:{...bot,notifications:false},task,onBack(){},onEdit(){}}));
 assert.match(host.textContent,/Notifications are off for this Bot/);
 assert.equal((document.querySelector('[aria-label="Routine notifications: Finished"]') as HTMLButtonElement | null)?.disabled,true);
 globalThis.fetch=async()=>new Response('{}',{status:404});
});
test('a new run during a run-ref fetch starts a new read instead of reusing the old one',async()=>{
 let calls=0;const pending=[];
 globalThis.fetch=async(url)=>{ if(String(url).startsWith('/api/routine-history/latest')){ calls+=1; return new Promise<Response>((resolve)=>{ pending.push(resolve); }); } return new Response('{}',{status:404}); };
 const task={...original,id:'task-gen',lastRunAt:'2026-11-19T03:30:00Z'};
 useApp.setState({tasks:[task],routineRuns:{}});
 const first=r.refreshRoutineRuns(['task-gen']);
 useApp.setState({tasks:[{...task,lastRunAt:'2026-11-20T03:30:00Z'}]});
 const second=r.refreshRoutineRuns(['task-gen']);
 await new Promise((resolve)=>setTimeout(resolve,5));
 assert.equal(calls,2,'a newer run must not join the older in-flight read');
 pending[0](new Response(JSON.stringify({tasks:{'task-gen':{threadId:'old',runId:'old',at:'2026-11-19T03:30:01Z',status:'completed'}}}),{status:200,headers:{'content-type':'application/json'}}));
 pending[1](new Response(JSON.stringify({tasks:{'task-gen':{threadId:'new',runId:'new',at:'2026-11-20T03:30:01Z',status:'completed'}}}),{status:200,headers:{'content-type':'application/json'}}));
 await Promise.all([first,second]);
 assert.equal(useApp.getState().routineRuns['task-gen'].threadId,'new');
 globalThis.fetch=async()=>new Response('{}',{status:404});
});
test('a successful read that still lags the new dispatch does not present the old run as current',async()=>{
 const task={...original,id:'task-lag-ref',threadId:null,threadMode:'new_thread',runCount:2,lastRunAt:'2026-11-20T03:30:00Z',lastRunStatus:'succeeded'};
 useApp.setState({tasks:[task],routineRuns:{'task-lag-ref':{threadId:'old-run',runId:'old-run-run',at:'2026-11-19T03:30:00Z',status:'waiting'}},routineRunsStale:{},threads:{'old-run':own('old-run',{status:'waiting',pendingRuntimeRequest:{id:'request',kind:'approval',blocking:true}})}} as any);
 globalThis.fetch=async()=>new Response(JSON.stringify({tasks:{'task-lag-ref':{threadId:'old-run',runId:'old-run-run',at:'2026-11-19T03:30:00Z',status:'waiting'}}}),{status:200,headers:{'content-type':'application/json'}});
 await r.refreshRoutineRuns(['task-lag-ref']);
 assert.equal((useApp.getState() as any).routineRunsStale['task-lag-ref'],true,'a lagging row is not the new dispatch');
 await render(h(RoutineRow,{task,onOpen(){}}));
 assert.doesNotMatch(host.textContent,/Needs attention/);
 globalThis.fetch=async()=>new Response('{}',{status:404});
});
test('a failed run-ref read marks the state stale so the list does not show old attention',async()=>{
 const task={...original,id:'task-stale',threadId:null,threadMode:'new_thread',runCount:1,lastRunAt:'2026-11-19T03:30:00Z',lastRunStatus:'succeeded'};
 useApp.setState({tasks:[task],routineRuns:{'task-stale':{threadId:'new-run',runId:'new-run-run',at:'2026-11-19T03:30:00Z',status:'waiting'}},routineRunsStale:{},threads:{'new-run':own('new-run',{status:'waiting',pendingRuntimeRequest:{id:'request',kind:'approval',blocking:true}})}} as any);
 globalThis.fetch=async()=>new Response('{}',{status:500});
 await r.refreshRoutineRuns(['task-stale']);
 assert.equal((useApp.getState() as any).routineRunsStale['task-stale'],true,'a failure must be visible, not silently stale');
 await render(h(RoutineRow,{task,onOpen(){}}));
 assert.doesNotMatch(host.textContent,/Needs attention/,'an unreadable refresh must not keep showing old attention');
 assert.match(host.textContent,/Run state unavailable/,'the stale state is disclosed');
 globalThis.fetch=async()=>new Response('{}',{status:404});
});
test('persisted run refs load once per batch and never replace a newer run',async()=>{
 let calls=0;
 globalThis.fetch=async(url)=>{ if(String(url).startsWith('/api/routine-history/latest')){ calls+=1; await new Promise((resolve)=>setTimeout(resolve,20)); return new Response(JSON.stringify({tasks:{'task-1':{threadId:'thread-1',runId:'run-1',at:'2026-11-19T03:30:00Z',status:'completed'}}}),{status:200,headers:{'content-type':'application/json'}}); } return new Response('{}',{status:404}); };
 await Promise.all([r.refreshRoutineRuns(['task-1']),r.refreshRoutineRuns(['task-1'])]);
 assert.equal(calls,1,'two renders must share one read');
 assert.deepEqual(useApp.getState().routineRuns['task-1'],{threadId:'thread-1',runId:'run-1',at:'2026-11-19T03:30:00Z',status:'completed'});
 // A slow older response must not overwrite a newer run already in the store.
 useApp.setState({routineRuns:{'task-1':{threadId:'thread-2',runId:'run-2',at:'2026-11-19T04:00:00Z',status:'running'}}});
 globalThis.fetch=async()=>new Response(JSON.stringify({tasks:{'task-1':{threadId:'thread-1',runId:'run-1',at:'2026-11-19T03:30:00Z',status:'completed'}}}),{status:200,headers:{'content-type':'application/json'}});
 await r.refreshRoutineRuns(['task-1']);
 assert.equal(useApp.getState().routineRuns['task-1'].runId,'run-2');
 globalThis.fetch=async()=>new Response('{}',{status:404});
});
test('a routine moved to another thread keeps the waiting run of the thread that produced it',async()=>{
 const task={...original,id:'routine-moved',threadId:'thread-B',threadMode:'continue',runCount:1,lastRunAt:'2026-11-19T03:30:00Z',lastRunStatus:'succeeded'};
 useApp.setState({tasks:[task],routineRuns:{[task.id]:{threadId:'thread-A',runId:'run-A',at:'2026-11-19T03:30:00Z',status:'waiting'}},threads:{'thread-A':own('thread-A',{status:'waiting',latestRunId:'run-A',pendingRuntimeRequest:{id:'request',kind:'approval',blocking:true}}),'thread-B':own('thread-B',{status:'idle',latestRunId:null})}} as any);
 await render(h(RoutineRow,{task,onOpen(){}}));
 assert.match(host.textContent,/Needs attention/,'the verified run thread must win over the moved task thread');
});
test('a new-thread routine with a waiting run shows Needs attention in the routines list',async()=>{
 const task={...original,id:'routine-new-attention',threadId:null,threadMode:'new_thread',runCount:1,lastRunAt:'2026-11-19T03:30:00Z',lastRunStatus:'succeeded'};
 useApp.setState({tasks:[task],routineRuns:{[task.id]:{threadId:'new-run',runId:'new-run-run',at:'2026-11-19T03:30:00Z',status:'waiting'}},threads:{'new-run':own('new-run',{status:'waiting',pendingRuntimeRequest:{id:'request',kind:'approval',blocking:true}})}} as any);
 await render(h(RoutineRow,{task,onOpen(){}}));
 assert.match(host.textContent,/Needs attention/,'the list cannot show a new-thread wait today');
});
test('a manual wait in a routine conversation never paints the list as routine attention',async()=>{
 const task={...original,id:'routine-manual-list',threadId:null,threadMode:'new_thread',runCount:1,lastRunAt:'2026-11-19T03:30:00Z',lastRunStatus:'succeeded'};
 useApp.setState({tasks:[task],routineRuns:{[task.id]:{threadId:'new-run',runId:'routine-run',at:'2026-11-19T03:30:00Z',status:'completed'}},threads:{'new-run':own('new-run',{status:'waiting',latestRunId:'manual-run',pendingRuntimeRequest:{id:'request',kind:'approval',blocking:true}})}} as any);
 await render(h(RoutineRow,{task,onOpen(){}}));
 assert.doesNotMatch(host.textContent,/Needs attention/);
 const bound={...original,id:'routine-manual-own',threadId:'own-thread',threadMode:'continue',runCount:1,lastRunAt:'2026-11-19T03:30:00Z',lastRunStatus:'succeeded'};
 useApp.setState({tasks:[bound],routineRuns:{[bound.id]:{threadId:'own-thread',runId:'routine-run',at:'2026-11-19T03:30:00Z',status:'completed'}},threads:{'own-thread':own('own-thread',{status:'waiting',latestRunId:'manual-run',pendingRuntimeRequest:{id:'request',kind:'approval',blocking:true}})}} as any);
 await render(h(RoutineRow,{task:bound,onOpen(){}}));
 assert.doesNotMatch(host.textContent,/Needs attention/,'a manual turn in an own routine thread is not routine attention');
});
test('a main-chat routine exposes its own choices with the compatible chat defaults',async()=>{
 const task={...original,threadId:'thread',threadMode:'continue',runCount:1,lastRunAt:'2026-11-19T03:30:00Z',lastRunStatus:'succeeded'};
 useApp.setState({threads:{thread:{id:'thread',modelSelection:model,latestRunId:'run-1'}},routineAlerts:{}});
 globalThis.fetch=async(url)=>{ if(String(url).startsWith('/api/routine-history')) return new Response(JSON.stringify({rows:[],observingSince:'2026-11-01T00:00:00Z',incomplete:true,observing:true}),{status:200,headers:{'content-type':'application/json'}}); return new Response('{}',{status:404}); };
 await render(h(RoutineDetail,{bot,task,onBack(){},onEdit(){}}));
 assert.match(host.textContent,/follow the Bot’s Notifications switch/);
 const checked=(label)=>document.querySelector(`[aria-label="Routine notifications: ${label}"]`).getAttribute('aria-checked');
 assert.equal(checked('Finished'),'true');
 assert.equal(checked('Failed'),'false');
 assert.equal(checked('Needs attention'),'true');
 globalThis.fetch=async()=>new Response('{}',{status:404});
});
test('an ambiguous routine in a shared project can be linked explicitly from its detail',async()=>{
 const other={...bot,slug:'other',name:'Other',mainThreadId:'other-thread'};
 const task={...original,id:'routine-shared',threadId:'shared-thread',threadMode:'continue',runCount:1,lastRunAt:'2026-11-19T03:30:00Z',lastRunStatus:'succeeded'};
 useApp.setState({bots:{lab:bot,other},routineAlerts:{},threads:{'shared-thread':own('shared-thread')}});
 const puts=[];
 globalThis.fetch=async(url,init)=>{ if(String(url).startsWith('/api/routine-alerts/')&&init?.method==='PUT'){ const body=JSON.parse(String(init.body)); puts.push([String(url),body]); return new Response(JSON.stringify({task:{...body}}),{status:200,headers:{'content-type':'application/json'}}); } if(String(url).startsWith('/api/routine-history')) return new Response(JSON.stringify({rows:[],observingSince:'2026-11-01T00:00:00Z',incomplete:true,observing:true}),{status:200,headers:{'content-type':'application/json'}}); return new Response('{}',{status:404}); };
 await render(h(RoutineDetail,{bot,task,onBack(){},onEdit(){}}));
 assert.match(host.textContent,/Bot association unavailable/);
 await click(button('Link it to Lab'));
 assert.deepEqual(puts.at(-1)[1],{bot:'lab'});
 assert.equal(useApp.getState().routineAlerts[task.id].bot,'lab');
 useApp.setState({bots:{lab:bot}});
 globalThis.fetch=async()=>new Response('{}',{status:404});
});

test('a failed move archives the conversation it started and leaves the routine in the chat',async()=>{
 const chatModel={instanceId:'pi',model:'chat-model',options:[]};const next={instanceId:'pi',model:'next',options:[]};
 const task={...original,threadId:'thread',threadMode:'continue',modelSelection:chatModel};
 useApp.setState({bots:{lab:{...bot,model:chatModel}},threads:{thread:{id:'thread',modelSelection:chatModel}},tasks:[structuredClone(task)]});
 transport=async(tag)=>{if(tag==='orchestration.launchThread')return{threadId:'routine-thread'};throw new Error('Nope');};
 await assert.rejects(r.setRoutineModel(task,bot,next),/Nope/);
 assert.deepEqual(calls.find(c=>c.tag==='dispatch').payload,{type:'thread.archive',threadId:'routine-thread'});
 assert.equal(useApp.getState().tasks.find(t=>t.id===task.id).threadId,'thread');
});
test('a routine cannot be moved while a run is in progress',async()=>{
 const chatModel={instanceId:'pi',model:'chat-model',options:[]};
 useApp.setState({bots:{lab:{...bot,model:chatModel}},threads:{thread:{id:'thread',modelSelection:chatModel}}});
 const task={...original,threadId:'thread',threadMode:'continue',modelSelection:chatModel,lastRunStatus:'running'};
 await render(h(RoutineDetail,{bot,task,onBack(){},onEdit(){}}));
 assert.equal(button('Use its own model…').disabled,true);
 assert.match(host.textContent,/A run is in progress/);
});

test('a routine reply that ends in (pass) is a quiet pass, not a report body',async()=>{
 const task={...original,id:'routine-pass',threadId:'thread',threadMode:'continue'};
 const threadShell={id:'thread',status:'completed',activityRunStatus:'completed',pendingRuntimeRequest:null,latestRunId:'run-pass'};
 const projection={messages:[{id:'message-pass',runId:'run-pass',scheduledTaskId:task.id}],runs:[{id:'run-pass',userMessageId:'message-pass',status:'completed',requestedAt:'2026-10-30T08:00:00Z',startedAt:'2026-10-30T08:00:01Z',completedAt:'2026-10-30T08:00:30Z'}],turnItems:[{id:'reply-pass',type:'assistant_message',runId:'run-pass',text:"Product newsletter, doesn't qualify. (pass)"}]};
 t3.call=async(tag)=>{assert.equal(tag,'orchestration.getThreadProjection');return projection;};
 const report=await r.readRoutineReport(task,threadShell);
 assert.equal(report.state,'passed');
 assert.equal(report.summary,'Nothing to report.');
 assert.equal(report.threadId,'thread');
 // A status line containing the word is a report, and its text stays the summary.
 projection.messages[0].scheduledTaskId='routine-status';
 projection.turnItems[0].text='Nightly checks:\n- lint (pass)';
 const reported=await r.readRoutineReport({...task,id:'routine-status'},threadShell);
 assert.equal(reported.state,'finished');
 assert.match(reported.summary,/- lint \(pass\)/);
});

// Inline editing: each field of a routine is edited where it is shown, one at a time.
const field=(label:string)=>document.querySelector<HTMLInputElement|HTMLTextAreaElement>(`[aria-label="${label}"]`);
const there=(label:string)=>Boolean(field(label));
const typeInto=async(el:HTMLInputElement|HTMLTextAreaElement|null,value:string)=>{
 assert.ok(Boolean(el),'the field is on screen');
 const proto=el instanceof window.HTMLTextAreaElement?window.HTMLTextAreaElement.prototype:window.HTMLInputElement.prototype;
 Object.getOwnPropertyDescriptor(proto,'value')!.set!.call(el,value);
 await act(async()=>{el.dispatchEvent(new window.Event('input',{bubbles:true}));});
};
const chooseUnit=async(unit:string)=>{
 const select=document.querySelector<HTMLSelectElement>('[aria-label="Unit"]');
 assert.ok(Boolean(select),'the unit picker is on screen');
 Object.getOwnPropertyDescriptor(window.HTMLSelectElement.prototype,'value')!.set!.call(select,unit);
 await act(async()=>{select.dispatchEvent(new window.Event('change',{bubbles:true}));});
};
const pressEscape=async(init:KeyboardEventInit={})=>{
 const target=document.activeElement??document.body;
 await act(async()=>{target.dispatchEvent(new window.KeyboardEvent('keydown',{key:'Escape',bubbles:true,cancelable:true,...init}));});
};
const upserts=()=>calls.filter(c=>c.tag==='scheduledTasks.upsert');
// A control has the focus: happy-dom nodes are compared as booleans so a failure never serializes the DOM.
const focused=(selector:string)=>assert.ok(document.activeElement===document.querySelector(selector),`${selector} has the focus`);
// The store is what a save reads, so a task of its own lives there before it is opened.
const mount=async(task:any)=>{useApp.setState({tasks:[structuredClone(task)]});await render(h(LiveRoutine,{bot,task}));};
const announcement=async()=>{await act(async()=>{await new Promise(resolve=>window.setTimeout(resolve,40));});return host.textContent;};

test('an inline title edit saves only the name and keeps every other stored field',async()=>{
 const task={...original,threadId:'thread',threadMode:'continue',workspaceStrategy:{type:'root'},createdBy:'agent',creationSource:'mcp'};
 await mount(task);
 await click(document.querySelector('[aria-label="Edit title"]'));
 assert.ok(there('Routine name'),'opening the title shows the field where the title was');
 await typeInto(field('Routine name'),'Renamed routine');
 await click(button('Save'));
 assert.equal(upserts().length,1);
 const saved=upserts()[0].payload;
 assert.equal(saved.title,'Renamed routine');assert.equal(saved.prompt,task.prompt);assert.deepEqual(saved.schedule,task.schedule);
 assert.equal(saved.enabled,task.enabled);assert.equal(saved.threadId,'thread');assert.equal(saved.threadMode,'continue');
 assert.deepEqual(saved.workspaceStrategy,{type:'root'});assert.deepEqual(saved.modelSelection,model);assert.equal(saved.runtimeMode,'auto');assert.equal(saved.interactionMode,'plan');
 assert.equal(saved.createdBy,'agent');assert.equal(saved.creationSource,'mcp');assert.equal(saved.requireExisting,true);assert.ok(saved.commandId);
 assert.ok(!('environmentId' in saved),'the machine travels beside the payload, not inside it');
 assert.ok(!there('Routine name'),'the field closes when the save lands');
 focused('[aria-label="Edit title"]');
 assert.match(await announcement(),/Title updated\./);
});

test('an inline instruction edit keeps an inherited schedule and a destination T3 never stored',async()=>{
 const task={...original,schedule:{type:'interval',everyMs:30_000}};
 await mount(task);
 assert.equal(button('Edit in chat').textContent.trim(),'Edit in chat','the conversation route is still there');
 await click(document.querySelector('[aria-label="Edit instruction"]'));
 assert.ok(!document.querySelector('[aria-label="Edit instruction"]'),'the action hides while that field is open');
 assert.ok(there('Routine instructions'),'the card becomes a field with room for the text');
 await typeInto(field('Routine instructions'),'New instructions');
 await click(button('Save'));
 const saved=upserts()[0].payload;
 assert.equal(saved.prompt,'New instructions');
 assert.deepEqual(saved.schedule,{type:'interval',everyMs:30_000},'an interval T3 accepted before this form existed is not rounded up');
 assert.ok(!('threadMode' in saved),'a routine with no stored mode keeps having none');
 focused('[aria-label="Edit instruction"]');
 assert.match(await announcement(),/Instructions updated\./);
});

test('an empty name or instruction is refused inline and nothing is sent',async()=>{
 await mount(original);
 await click(document.querySelector('[aria-label="Edit title"]'));
 await typeInto(field('Routine name'),'   ');
 await click(button('Save'));
 assert.equal(upserts().length,0);
 assert.equal(field('Routine name')?.getAttribute('aria-invalid'),'true');
 assert.match(host.textContent,/Enter a routine name\./);
 focused('[aria-label="Routine name"]');
 await click(button('Cancel'));
 await click(button('Discard'));
 await click(document.querySelector('[aria-label="Edit instruction"]'));
 await typeInto(field('Routine instructions'),'\n ');
 await click(button('Save'));
 assert.equal(upserts().length,0);
 assert.equal(field('Routine instructions')?.getAttribute('aria-invalid'),'true');
 assert.ok(field('Routine instructions')?.getAttribute('aria-describedby'));
});

test('the schedule editor saves an interval and refuses one under a minute',async()=>{
 await mount(original);
 await click(document.querySelector('[aria-label="Edit schedule"]'));
 assert.equal(document.querySelectorAll('input[type="radio"]').length,3,'one choice per kind of schedule');
 assert.equal(document.querySelectorAll<HTMLInputElement>('input[type="radio"]')[0].checked,false,'the stored daily time is not an interval');
 await act(async()=>{document.querySelectorAll<HTMLInputElement>('input[type="radio"]')[0].click();});
 await typeInto(field('How often'),'2');
 await chooseUnit('hours');
 await click(button('Save'));
 assert.deepEqual(upserts()[0].payload.schedule,{type:'interval',everyMs:7_200_000});
 focused('[aria-label="Edit schedule"]');
 assert.match(await announcement(),/Schedule updated\./);

 await click(document.querySelector('[aria-label="Edit schedule"]'));
 await typeInto(field('How often'),'0');
 await click(button('Save'));
 assert.equal(upserts().length,1,'an interval under a minute is not sent');
 assert.equal(field('How often')?.getAttribute('aria-invalid'),'true');
 assert.match(host.textContent,/at least 1/);
});

test('a daily time saves its weekdays, and all seven days read as every day',async()=>{
 await mount(original);
 await click(document.querySelector('[aria-label="Edit schedule"]'));
 assert.ok(there('Time'),'the stored daily time opens on its own kind');
 await typeInto(field('Time'),'11:15');
 await click(button('Save'));
 assert.deepEqual(upserts()[0].payload.schedule,{type:'fixed_time',timeOfDay:'11:15',weekdays:[1,2,3,4,5]});

 // Every day checked is every day: no list to keep.
 await click(document.querySelector('[aria-label="Edit schedule"]'));
 await act(async()=>{document.querySelector<HTMLInputElement>('[aria-label="Saturday"]')!.click();});
 await act(async()=>{document.querySelector<HTMLInputElement>('[aria-label="Sunday"]')!.click();});
 await click(button('Save'));
 assert.deepEqual(upserts()[1].payload.schedule,{type:'fixed_time',timeOfDay:'11:15'});

 await click(document.querySelector('[aria-label="Edit schedule"]'));
 for(const day of ['Monday','Tuesday','Wednesday','Thursday','Friday','Saturday','Sunday'])await act(async()=>{document.querySelector<HTMLInputElement>(`[aria-label="${day}"]`)!.click();});
 await click(button('Save'));
 assert.equal(upserts().length,2,'a week with no day cannot be saved');
 assert.match(host.textContent,/Choose at least one day/);
 assert.match(host.textContent,/Uses the T3 server’s clock and daylight saving rules\./);
});

test('a one-off keeps its exact instant when untouched and saves the picked clock with its offset',async()=>{
 const task={...original,schedule:{type:'once',runAt:'2027-11-20T09:30:00+01:00'}};
 await mount(task);
 await click(document.querySelector('[aria-label="Edit schedule"]'));
 assert.ok(there('Date and time'),'the stored date opens in a date field');
 assert.equal(field('Date and time')?.value,r.localDateTime(task.schedule.runAt));
 await click(button('Save'));
 assert.deepEqual(upserts()[0].payload.schedule,{type:'once',runAt:'2027-11-20T09:30:00+01:00'},'an untouched instant keeps the offset it was stored with');

 await click(document.querySelector('[aria-label="Edit schedule"]'));
 await typeInto(field('Date and time'),'2028-01-02T08:15');
 await click(button('Save'));
 const saved=upserts()[1].payload.schedule;
 assert.equal(saved.type,'once');
 assert.equal(Date.parse(saved.runAt),new Date(2028,0,2,8,15).getTime(),'the wall clock the user picked is what runs');
 assert.match(saved.runAt,/^2028-01-02T08:15:00[+-]\d{2}:\d{2}$/);

 await click(document.querySelector('[aria-label="Edit schedule"]'));
 await typeInto(field('Date and time'),'2020-01-01T09:00');
 await click(button('Save'));
 assert.equal(upserts().length,2,'a date in the past is not sent');
 assert.equal(field('Date and time')?.getAttribute('aria-invalid'),'true');
 assert.match(host.textContent,/in the future/);
});

test('a webhook routine has no schedule editor and editing its name or instruction keeps the trigger intact',async()=>{
 const task={...original,schedule:{type:'webhook',signature:{header:'x-signature',encoding:'hex',prefix:'sha256='},filters:[{path:'body.action',op:'equals',value:'opened'}],dedupe:{replayKey:'{{headers.x-id}}',coalesceWindowSeconds:120},maxDeliveryAgeMinutes:30},webhook:{url:'https://hooks.example.invalid/private-token',path:'/private-token',hasSecret:true}};
 await mount(task);
 assert.ok(!document.querySelector('[aria-label="Edit schedule"]'),'a webhook has nothing to schedule');
 assert.doesNotMatch(host.textContent,/Signature header|Replay key|Coalesce key|Rotate URL token/);
 await click(document.querySelector('[aria-label="Edit title"]'));
 await typeInto(field('Routine name'),'Hook renamed');
 await click(button('Save'));
 const saved=upserts()[0].payload;
 assert.equal(saved.title,'Hook renamed');
 assert.deepEqual(saved.schedule,task.schedule,'the signature, filters and dedupe stay as they were');
 assert.ok(!JSON.stringify(saved).includes('private-token'),'the private URL never travels in a save');
 assert.ok(!('webhook' in saved));assert.ok(!('secret' in saved.schedule.signature));
 await click(document.querySelector('[aria-label="Edit instruction"]'));
 await typeInto(field('Routine instructions'),'New hook instruction');
 await click(button('Save'));
 assert.equal(upserts()[1].payload.prompt,'New hook instruction');
 assert.deepEqual(upserts()[1].payload.schedule,task.schedule);
});

test('the same routine id on two machines saves, reconciles and deletes on its own machine',async()=>{
 const local={...original,title:'Local routine',threadId:'thread',threadMode:'continue'};
 const remote={...original,environmentId:'env-remote',title:'Remote routine',threadId:'thread',threadMode:'continue'};
 useApp.setState({tasks:[local,remote]});
 const remoteCalls=[];
 const client=r.environmentT3('env-remote');
 client.connect=()=>{};
 client.call=async(tag:string,payload:any)=>{remoteCalls.push({tag,payload});return {task:{...remote,...payload}};};

 const saved=await r.updateRoutineDetails(remote,{title:'Remote renamed'});
 assert.equal(upserts().length,0,'this machine’s T3 is not asked about another machine’s routine');
 assert.equal(remoteCalls.length,1);assert.equal(remoteCalls[0].tag,'scheduledTasks.upsert');
 assert.ok(!('environmentId' in remoteCalls[0].payload),'the machine travels beside the payload');
 assert.equal(saved.environmentId,'env-remote');
 let tasks=useApp.getState().tasks;
 assert.equal(tasks.length,2);assert.equal(tasks.find(t=>t.environmentId==='env-remote')?.title,'Remote renamed');
 assert.equal(tasks.find(t=>t.environmentId===undefined)?.title,'Local routine','the other machine’s entry is untouched');

 await r.updateRoutineDetails(local,{prompt:'Local instruction'});
 assert.equal(upserts().length,1);assert.equal(remoteCalls.length,1,'a save goes to the machine that owns the routine');
 tasks=useApp.getState().tasks;
 assert.equal(tasks.find(t=>t.environmentId===undefined)?.prompt,'Local instruction');
 assert.equal(tasks.find(t=>t.environmentId==='env-remote')?.prompt,remote.prompt);

 transport=async()=>({id:local.id});
 await r.removeRoutine(local);
 tasks=useApp.getState().tasks;
 assert.equal(tasks.length,1);assert.equal(tasks[0].environmentId,'env-remote','deleting one machine’s routine leaves the other');
});

test('repeated Save clicks send one upsert, and a failure keeps the draft to retry',async()=>{
 let resolve:((value:unknown)=>void)|undefined;
 transport=()=>new Promise(done=>{resolve=done;});
 await mount(original);
 await click(document.querySelector('[aria-label="Edit title"]'));
 await typeInto(field('Routine name'),'Renamed once');
 await act(async()=>{const save=button('Save');save.click();save.click();});
 assert.equal(upserts().length,1,'a second click is not a second save');
 assert.ok(Boolean(button('Saving…')));
 assert.ok(there('Routine name'),'the field stays while the save is in flight');
 assert.equal(field('Routine name')?.disabled,true,'draft controls stay disabled while saving');
 await act(async()=>{resolve?.({task:{...original,title:'Renamed once'}});});
 assert.ok(!there('Routine name'));

 transport=async()=>{throw Error('Denied');};
 await click(document.querySelector('[aria-label="Edit title"]'));
 await typeInto(field('Routine name'),'Renamed twice');
 await click(button('Save'));
 assert.match(host.textContent,/Denied/);
 assert.equal(field('Routine name')?.value,'Renamed twice','the draft survives a failed save');
 focused('[aria-label="Routine name"]');
 transport=async(tag,payload)=>({task:{...original,...payload}});
 await click(button('Save'));
 assert.equal(upserts().length,3);assert.ok(!there('Routine name'));
});

test('a change another client made to the field being edited is refused and the draft stays',async()=>{
 useApp.setState({tasks:[structuredClone(original)]});
 // This view holds the version it opened: another client rewrites the routine while the field is being typed.
 await render(h(RoutineDetail,{bot,task:original,onBack(){},onEdit(){}}));
 await click(document.querySelector('[aria-label="Edit title"]'));
 await typeInto(field('Routine name'),'My new name');
 await act(async()=>useApp.setState(s=>({tasks:s.tasks.map(t=>({...t,title:'Renamed elsewhere'}))})));
 await click(button('Save'));
 assert.equal(upserts().length,0,'the field someone else just changed is not overwritten');
 assert.match(host.textContent,/changed somewhere else/);
 assert.equal(field('Routine name')?.value,'My new name','the draft is still here to review');
});

test('leaving an editor with an unsaved draft asks first, and an untouched one just closes',async()=>{
 await mount(original);
 await click(document.querySelector('[aria-label="Edit title"]'));
 assert.doesNotMatch(host.textContent,/Discard changes\?/,'nothing typed, nothing to ask');
 await click(document.querySelector('[aria-label="Edit instruction"]'));
 assert.ok(there('Routine instructions'),'an untouched field opens the next one directly');
 await click(button('Cancel'));
 assert.ok(!there('Routine instructions'));
 focused('[aria-label="Edit instruction"]');

 await click(document.querySelector('[aria-label="Edit instruction"]'));
 await typeInto(field('Routine instructions'),'Half-typed');
 await click(document.querySelector('[aria-label="Edit schedule"]'));
 assert.match(host.textContent,/Discard changes\?/);
 assert.equal(document.activeElement?.textContent,'Keep editing','the safe choice has the focus');
 await click(button('Keep editing'));
 assert.doesNotMatch(host.textContent,/Discard changes\?/);
 assert.equal(field('Routine instructions')?.value,'Half-typed','keeping the draft keeps the text');
 focused('[aria-label="Routine instructions"]');
 await click(button('Cancel'));
 assert.match(host.textContent,/Discard changes\?/);
 await click(button('Discard'));
 assert.ok(!there('Routine instructions'),'discarding closes the editor');
 assert.ok(Boolean(document.querySelector('[aria-label="Edit schedule"]')));
 assert.equal(upserts().length,0,'a discarded draft sends nothing');

 let chatEdits=0;
 await render(h(RoutineDetail,{bot,task:original,onBack(){},onEdit(){chatEdits++;}}));
 await click(document.querySelector('[aria-label="Edit title"]'));
 await typeInto(field('Routine name'),'Draft before chat');
 await click(button('Edit in chat'));
 assert.equal(chatEdits,0,'Edit in chat asks before discarding an inline draft');
 assert.match(host.textContent,/Discard changes\?/);
 await click(button('Discard'));
 assert.equal(chatEdits,1,'discarding proceeds to Edit in chat');
});

test('Escape closes the field without reaching the app shortcut and never interrupts a composition',async()=>{
 const seen:string[]=[];
 const listener=(event:KeyboardEvent)=>{seen.push(event.key);};
 window.addEventListener('keydown',listener);
 try{
  await mount(original);
  await click(document.querySelector('[aria-label="Edit title"]'));
  await typeInto(field('Routine name'),'Typing…');
  await pressEscape({isComposing:true});
  assert.ok(there('Routine name'),'an Escape that belongs to an input method is left alone');
  assert.doesNotMatch(host.textContent,/Discard changes\?/);
  await pressEscape();
  assert.match(host.textContent,/Discard changes\?/,'a draft asks before Escape throws it away');
  await click(button('Discard'));
  assert.ok(!there('Routine name'));
  await click(document.querySelector('[aria-label="Edit title"]'));
  await pressEscape();
  assert.ok(!there('Routine name'),'an untouched field closes on Escape');
  assert.deepEqual(seen,['Escape'],'only the composing key reached the app shortcut');
  focused('[aria-label="Edit title"]');
 }finally{window.removeEventListener('keydown',listener);}
});

test('a running routine still edits its fields, with a note about when the change applies',async()=>{
 const task={...original,lastRunStatus:'running'};
 await render(h(RoutineDetail,{bot,task,onBack(){},onEdit(){}}));
 await click(document.querySelector('[aria-label="Edit title"]'));
 assert.ok(there('Routine name'),'a run in progress does not block editing the name');
 assert.match(host.textContent,/Changes apply to future runs\./);
 await click(button('Cancel'));
 await click(document.querySelector('[aria-label="Edit instruction"]'));
 assert.match(host.textContent,/Changes apply to future runs\./);
});

test('the helpers keep a stored schedule exact and refuse a new one under a minute',()=>{
 const inherited=r.parseRoutineTask({...original,schedule:{type:'interval',everyMs:30_000}});
 assert.deepEqual(r.routineSaveInput(inherited,{title:'Renamed'}).schedule,{type:'interval',everyMs:30_000});
 assert.deepEqual(r.routineSaveInput(inherited,{schedule:{type:'interval',everyMs:30_000}}).schedule,{type:'interval',everyMs:30_000});
 assert.throws(()=>r.routineSaveInput(inherited,{schedule:{type:'interval',everyMs:45_000}}),/60000/,'a new value faces the strict rule');
 const past=r.parseRoutineTask({...original,schedule:{type:'once',runAt:'2020-01-01T09:00:00+01:00'}});
 assert.deepEqual(r.routineSaveInput(past,{prompt:'New'}).schedule,past.schedule,'a one-off that already ran keeps its instant');
 for(const [mode,expected] of [['continue','continue'],['fresh_session','fresh_session'],[undefined,undefined]] as const){
  const stored=r.parseRoutineTask({...original,threadId:'thread',...(mode?{threadMode:mode}:{})});
  assert.equal(r.routineSaveInput(stored,{title:'Renamed'}).threadMode,expected,'the destination T3 stored is the one saved back');
 }
 assert.throws(()=>r.routineSaveInput(past,{prompt:'   '}),/required/);
 assert.throws(()=>r.routineSaveInput(past,{title:''}),/required/);
 assert.equal(r.routineScheduleSame({type:'fixed_time',timeOfDay:'9:00'},{type:'fixed_time',timeOfDay:'09:00',weekdays:[0,1,2,3,4,5,6]}),true,'an omitted every-day list says every day');
 assert.equal(r.routineScheduleSame({type:'interval',everyMs:60_000},{type:'fixed_time',timeOfDay:'09:00'}),false);
 assert.deepEqual(r.routineScheduleDraft({type:'interval',everyMs:90_000}),{type:'interval',amount:'90',unit:'seconds'},'an inherited value under a minute is shown exactly');
 assert.deepEqual(r.routineScheduleDraft({type:'interval',everyMs:7_200_000}),{type:'interval',amount:'2',unit:'hours'});
 assert.deepEqual(r.routineScheduleDraft({type:'fixed_time',timeOfDay:'09:00',weekdays:[1]}),{type:'fixed_time',timeOfDay:'09:00',weekdays:[1]});
 assert.deepEqual(r.routineScheduleDraft({type:'fixed_time',timeOfDay:'9:00'}).weekdays,[0,1,2,3,4,5,6]);
});

test('Back from the panel while a draft is open asks before leaving the routine',async()=>{
 const b={...bot,shape:'blob',color:'blue'};useApp.setState({bots:{lab:b},detailsTab:'details'});
 await render(h(Details,{bot:b,threadId:null}));
 await click([...host.querySelectorAll('button')].find(el=>el.textContent.startsWith(original.title)));
 await click(document.querySelector('[aria-label="Edit title"]'));
 await typeInto(field('Routine name'),'Half-typed');
 await click(document.querySelector('.details-back'));
 assert.match(host.textContent,/Discard changes\?/);
 assert.match(host.textContent,/History/,'the routine is still open');
 await click(button('Discard'));
 assert.ok(!host.textContent.includes('History'),'discarding leaves the routine page');
 assert.equal(upserts().length,0);
});

test('live view detects an external edit to the open field after re-render and lets a second Save proceed',async()=>{
 await render(h(LiveRoutine,{bot,task:original}));
 await click(document.querySelector('[aria-label="Edit title"]'));
 await typeInto(field('Routine name'),'My draft title');
 // Another client updates the routine's title in the store, re-rendering LiveRoutine while the editor is open.
 await act(async()=>{useApp.setState({tasks:[{...original,title:'Changed elsewhere'}]});});
 await click(button('Save'));
 assert.equal(upserts().length,0,'first Save refuses to overwrite the unseen external edit');
 assert.match(host.textContent,/changed somewhere else/);
 assert.equal(field('Routine name')?.value,'My draft title','draft stays intact after conflict');
 await click(button('Save'));
 assert.equal(upserts().length,1,'second Save after reviewing proceeds');
 assert.equal(upserts()[0].payload.title,'My draft title');
});

test('non-integer inherited sub-minute interval survives untouched schedule save',async()=>{
 const subSecond={type:'interval',everyMs:1500};
 const draft=r.routineScheduleDraft(subSecond);
 assert.deepEqual(r.routineScheduleFromDraft(draft,subSecond),subSecond);
 await mount({...original,schedule:{type:'interval',everyMs:90_000}});
 await click(document.querySelector('[aria-label="Edit schedule"]'));
 assert.equal((document.querySelector('[aria-label="Unit"]') as HTMLSelectElement|null)?.value,'seconds','a 90-second interval displays Seconds, not Minutes');
});

test('gate script UI tracks scheduledTaskGateScripts, hides on webhooks, omits gateTimeoutSeconds, and clears with null',async()=>{
 const features=useApp.getState().runtimeFeatures;
 // Older T3 without scheduledTaskGateScripts: no gate script. Advanced still shows for this machine's
 // routines, because the gateway keeps their fallback chain (server/routine-fallbacks.mts).
 await mount(original);
 assert.match(host.textContent,/No fallback models configured\./);
 assert.ok(!document.querySelector('[aria-label="Gate script"]'));

 // Webhook routines hide gate scripts even when T3 advertises scheduledTaskGateScripts.
 const webhookTask={...original,schedule:{type:'webhook',signature:null}};
 useApp.setState({runtimeFeatures:{...features,scheduledTaskGateScripts:true}});
 await mount(webhookTask);
 assert.match(host.textContent,/No fallback models configured\./,'a webhook routine has no gate script');

 // Timed routine on T3 with scheduledTaskGateScripts shows gate editor with no timeout control.
 transport=async(_tag,payload)=>{
  const next={...original,...payload};
  if(payload.gateScript===null)delete next.gateScript;
  return {task:next};
 };
 await mount(original);
 await click(document.querySelector('[aria-label="Edit advanced options"]'));
 const textarea=document.querySelector('[aria-label="Gate script"]') as HTMLTextAreaElement|null;
 assert.ok(textarea,'gate script textarea shown');
 assert.equal(document.querySelector('input[type="number"]'),null,'no no-op gate timeout input');
 assert.doesNotMatch(host.textContent,/T3_GATE_STATE_FILE/);
 await typeInto(textarea,'  test -n "$(git status --porcelain)"  ');
 await click(button('Save'));
 assert.equal(upserts().length,1);
 assert.equal(upserts()[0].payload.gateScript,'test -n "$(git status --porcelain)"');
 assert.equal('gateTimeoutSeconds' in upserts()[0].payload,false);
 assert.equal(useApp.getState().tasks[0].gateScript,'test -n "$(git status --porcelain)"');

 // Clearing the gate script sends null so T3 removes it.
 await click(document.querySelector('[aria-label="Edit advanced options"]'));
 await typeInto(document.querySelector('[aria-label="Gate script"]'),'   ');
 await click(button('Save'));
 assert.equal(upserts().length,2);
 assert.equal(upserts()[1].payload.gateScript,null);
 assert.equal('gateTimeoutSeconds' in upserts()[1].payload,false);
 assert.equal('gateScript' in useApp.getState().tasks[0],false);
});

test('a chain the gateway keeps: a late load never counts as removed, and saving only the chain leaves T3 alone',async()=>{
 const chain=[{instanceId:'backup',model:'backup-model'}];
 const puts: unknown[]=[];
 let release=()=>{};
 const loaded=new Promise<void>(resolve=>{release=resolve;});
 globalThis.fetch=async(url,init)=>{
  const path=String(url);
  if(path==='/api/routine-fallbacks'&&!init?.method){ await loaded; return new Response(JSON.stringify({tasks:{[original.id]:{fallbackModels:chain,updatedAt:'2026-12-14T00:00:00Z'}}}),{status:200,headers:{'content-type':'application/json'}}); }
  if(path===`/api/routine-fallbacks/${original.id}`&&init?.method==='PUT'){ const body=JSON.parse(String(init.body)); puts.push(body.fallbackModels); return new Response(JSON.stringify({taskId:original.id,fallbackModels:body.fallbackModels}),{status:200,headers:{'content-type':'application/json'}}); }
  return new Response('{}',{status:404});
 };
 useApp.setState({routineChains:{}});
 await mount(original);
 // Opened before the chains arrive: the draft fills in once they do, and an untouched save sends nothing.
 await click(document.querySelector('[aria-label="Edit advanced options"]'));
 await act(async()=>{release();await loaded;await new Promise(resolve=>setTimeout(resolve,0));});
 assert.equal(document.querySelectorAll('[aria-label="Remove"]').length,1,'the loaded chain fills the untouched draft');
 await click(button('Save'));
 assert.deepEqual(puts,[],'nothing changed, nothing saved');
 assert.match(host.textContent,/1 fallback model/);

 // Removing it saves on the gateway only: T3's task is not touched and the editor closes.
 await click(document.querySelector('[aria-label="Edit advanced options"]'));
 await click(document.querySelector('[aria-label="Remove"]'));
 await click(button('Save'));
 assert.deepEqual(puts,[[]]);
 assert.equal(upserts().length,0,'T3 is not asked to save anything');
 assert.match(host.textContent,/No fallback models configured\./);
 assert.ok(!button('Save'),'the editor closed');
 assert.deepEqual(useApp.getState().routineChains[original.id],[]);
});

test('gate script capability and learned refusals are scoped per owning environment',async()=>{
 const baseMachine={status:'online' as const,lastSeenAt:null,t3Version:'0.1.16',threebotVersion:'0.1.46',laptop:false,paired:true,lastError:null};
 const localMachine={...baseMachine,environmentId:'env-local',label:'Local',local:true,route:'local' as const,scheduledTaskGateScripts:true};
 const remoteOld={...baseMachine,environmentId:'env-remote-old',label:'Old Remote',local:false,route:'direct' as const,scheduledTaskGateScripts:false};
 const remoteNew={...baseMachine,environmentId:'env-remote-new',label:'New Remote',local:false,route:'direct' as const,scheduledTaskGateScripts:true};
 const features=useApp.getState().runtimeFeatures;

 // Local supports gate scripts, remote-old does not -> remote-old hides the gate editor.
 useApp.setState({machines:[localMachine,remoteOld,remoteNew],runtimeFeatures:{...features,scheduledTaskGateScripts:true}});
 resetT3Features({routineGateScript:'supported'});
 await mount({...original,environmentId:'env-remote-old'});
 assert.equal(document.querySelector('[aria-label="Edit advanced options"]'),null,'local support must not expose gate editor on older remote machine');

 // Local does NOT support gate scripts, remote-new does -> remote-new shows the gate editor.
 useApp.setState({machines:[{...localMachine,scheduledTaskGateScripts:false},remoteOld,remoteNew],runtimeFeatures:{...features,scheduledTaskGateScripts:false}});
 resetT3Features({routineGateScript:'unsupported'});
 await mount({...original,environmentId:'env-remote-new'});
 assert.ok(document.querySelector('[aria-label="Edit advanced options"]'),'capable remote machine shows gate editor even when local T3 lacks it');

 // A dropped save on a remote machine refuses only that remote machine, keeping local support intact.
 useApp.setState({machines:[localMachine,remoteOld,remoteNew],runtimeFeatures:{...features,scheduledTaskGateScripts:true}});
 resetT3Features({routineGateScript:'supported'});
 const remoteClient=r.environmentT3('env-remote-new');
 const prevRemoteCall=remoteClient.call;
 remoteClient.call=(async(_tag,payload)=>{
  const next: Record<string,unknown>={...original,...(payload as Record<string,unknown>)};
  delete next.gateScript;
  return {task:next};
 }) as typeof remoteClient.call;
 try{
  await mount({...original,environmentId:'env-remote-new'});
  await click(document.querySelector('[aria-label="Edit advanced options"]'));
  await typeInto(document.querySelector('[aria-label="Gate script"]'),'test -n "$(git status --porcelain)"');
  await click(button('Save'));
  assert.match(host.textContent,/didn't save those advanced routine options/);
  // Closing the failed editor hides the unsupported Advanced section for remote-new, while local still shows it.
  await click(button('Cancel'));
  await click(button('Discard'));
  assert.equal(document.querySelector('[aria-label="Edit advanced options"]'),null,'dropped remote save hides gate editor for that remote machine');
  await mount(original);
  assert.ok(document.querySelector('[aria-label="Edit advanced options"]'),'dropped remote save must not disable local gate support');
 }finally{
  remoteClient.call=prevRemoteCall;
 }
});

test('a Markdown-wrapped gate script gets a calm warning and saves exactly as typed',async()=>{
 useApp.setState({runtimeFeatures:{...useApp.getState().runtimeFeatures,scheduledTaskGateScripts:true}});
 transport=async(_tag,payload)=>({task:{...original,...payload}});
 await mount(original);
 await click(document.querySelector('[aria-label="Edit advanced options"]'));
 const fenced='```sh\ntest -n "$(git status --porcelain)"\n```';
 await typeInto(field('Gate script'),fenced);
 assert.equal(document.querySelector('[data-gate-wrapping]')?.getAttribute('data-gate-wrapping'),'fence');
 assert.match(host.textContent,/looks like a Markdown code block/);
 assert.equal(field('Gate script')!.value,fenced,'the field is never rewritten');
 await typeInto(field('Gate script'),'`exit 0`');
 assert.equal(document.querySelector('[data-gate-wrapping]')?.getAttribute('data-gate-wrapping'),'inline');
 await typeInto(field('Gate script'),'echo `date` > .bot/last-run');
 assert.equal(document.querySelector('[data-gate-wrapping]'),null,'command substitution inside a command is fine');
 await typeInto(field('Gate script'),fenced);
 await click(button('Save'));
 assert.equal(upserts().length,1,'a warning never blocks saving');
 assert.equal(upserts()[0].payload.gateScript,fenced,'saved as typed, backticks included');
});

test('Test gate runs the draft on this machine, shows each verdict, and clears when the script changes',async()=>{
 useApp.setState({runtimeFeatures:{...useApp.getState().runtimeFeatures,scheduledTaskGateScripts:true}});
 const posts:{url:string;body:unknown}[]=[];
 let reply:()=>Response|Promise<Response>=()=>new Response('{}',{status:404});
 globalThis.fetch=async(url,init)=>{
  const path=String(url);
  if(path.endsWith('/test-gate')&&init?.method==='POST'){posts.push({url:path,body:JSON.parse(String(init.body))});return reply();}
  return new Response('{}',{status:404});
 };
 const result=(patch:Record<string,unknown>)=>new Response(JSON.stringify({exitCode:0,signal:null,timedOut:false,durationMs:42,stdout:'',stderr:'',truncated:false,wouldRun:true,...patch}),{status:200,headers:{'content-type':'application/json'}});
 await mount(original);
 await click(document.querySelector('[aria-label="Edit advanced options"]'));
 assert.equal(button('Test gate'),undefined,'nothing to test until there is a script');
 await typeInto(field('Gate script'),'  exit 0  ');

 // Exit 0, held open first to show the running state.
 let release=()=>{};
 const held=new Promise<void>(resolve=>{release=resolve;});
 reply=async()=>{await held;return result({});};
 await click(button('Test gate'));
 const testing=button('Testing...');
 assert.ok(testing,'the button says it is running');
 assert.equal(testing!.disabled,true,'and cannot be pressed again');
 await act(async()=>{release();await held;await new Promise(resolve=>setTimeout(resolve,0));});
 assert.deepEqual(posts.at(-1),{url:`/api/bots/lab/routines/${original.id}/test-gate`,body:{script:'exit 0'}});
 assert.match(host.textContent,/Exit 0 · would run the Bot/);
 assert.match(host.textContent,/42 ms/);
 assert.equal(document.querySelector('[data-gate-test] details'),null,'no output block when nothing was printed');

 // A non-zero exit, with capped output.
 reply=()=>result({exitCode:1,wouldRun:false,durationMs:1500,stdout:'no changes',stderr:'warn',truncated:true});
 await click(button('Test gate'));
 assert.match(host.textContent,/Exit 1 · would skip \(0 tokens\)/);
 assert.match(host.textContent,/1\.5 s/);
 assert.equal(document.querySelector('[data-stream="stdout"]')?.textContent,'no changes');
 assert.equal(document.querySelector('[data-stream="stderr"]')?.textContent,'warn');
 assert.match(document.querySelector('[data-gate-test] summary')?.textContent??'',/first 8 KB of each stream/);
 assert.equal(document.querySelector('[data-gate-test] [role="status"] details'),null,'live region covers verdict/error only, not script output');
 assert.equal(document.querySelector('[data-stream="stdout"]')?.previousElementSibling?.textContent,'stdout','each stream is labeled');
 assert.equal(document.querySelector('[data-stream="stderr"]')?.previousElementSibling?.textContent,'stderr');

 // Editing the script drops the stale result, and testing saves nothing.
 await typeInto(field('Gate script'),'exit 1');
 assert.doesNotMatch(host.textContent,/would skip|would run/);
 assert.equal(upserts().length,0,'a test never saves the routine');

 reply=()=>result({exitCode:null,signal:'SIGKILL',timedOut:true,wouldRun:false,durationMs:30000});
 await click(button('Test gate'));
 assert.match(host.textContent,/Test stopped after 30s\. Scheduled gates have 60s\./);

 reply=()=>result({exitCode:null,wouldRun:false,durationMs:3,error:'spawn /bin/sh ENOENT'});
 await click(button('Test gate'));
 assert.match(host.textContent,/Could not start/);
 assert.match(host.textContent,/spawn \/bin\/sh ENOENT/);

 reply=()=>new Response(JSON.stringify({code:'busy',error:'A gate test is already running. Try again when it finishes.'}),{status:429,headers:{'content-type':'application/json'}});
 await click(button('Test gate'));
 assert.match(host.textContent,/A gate test is already running/);
 assert.equal(button('Test gate')!.disabled,false,'ready to try again');

 // Another routine starts clean.
 reply=()=>result({});
 await click(button('Test gate'));
 assert.match(host.textContent,/Exit 0 · would run the Bot/);
 // The open editor stays open on the next routine, but the result belonged to the last one.
 await mount({...original,id:'routine-2'});
 assert.ok(field('Gate script'));
 assert.doesNotMatch(host.textContent,/would run the Bot/);
 globalThis.fetch=async()=>new Response('{}',{status:404});
});

test('Test gate is not offered for an ambiguous routine in a shared project',async()=>{
 useApp.setState({runtimeFeatures:{...useApp.getState().runtimeFeatures,scheduledTaskGateScripts:true}});
 const other={...bot,slug:'other',name:'Other',mainThreadId:'other-thread'};
 const task={...original,id:'routine-shared',threadId:'shared-thread',threadMode:'continue',gateScript:'exit 0'};
 useApp.setState({bots:{lab:bot,other},routineAlerts:{},threads:{'shared-thread':own('shared-thread')}});
 try{
  await mount(task);
  assert.match(host.textContent,/Bot association unavailable/);
  const edit=document.querySelector('[aria-label="Edit advanced options"]');
  if(edit)await click(edit);
  assert.equal(button('Test gate'),undefined,'the gateway would refuse it, so it is not offered');
  assert.equal(document.querySelector('[data-gate-test]'),null);
 }finally{
  useApp.setState({bots:{lab:bot}});
 }
});

test('Test gate is not offered for a routine on another machine',async()=>{
 const baseMachine={status:'online' as const,lastSeenAt:null,t3Version:'0.1.16',threebotVersion:'0.1.46',laptop:false,paired:true,lastError:null};
 const localMachine={...baseMachine,environmentId:'env-local',label:'Local',local:true,route:'local' as const,scheduledTaskGateScripts:true};
 const remoteNew={...baseMachine,environmentId:'env-remote-new',label:'New Remote',local:false,route:'direct' as const,scheduledTaskGateScripts:true};
 useApp.setState({machines:[localMachine,remoteNew],runtimeFeatures:{...useApp.getState().runtimeFeatures,scheduledTaskGateScripts:true}});
 resetT3Features({routineGateScript:'supported'});
 try{
  await mount({...original,environmentId:'env-remote-new',gateScript:'exit 0'});
  await click(document.querySelector('[aria-label="Edit advanced options"]'));
  assert.ok(field('Gate script'),'the gate script is still editable there');
  assert.equal(button('Test gate'),undefined,'but only its own machine can run it');
  assert.equal(document.querySelector('[data-gate-test]'),null);

  // This machine's routine of a Bot hosted on another machine is not offered either.
  const savedBot=useApp.getState().bots.lab;
  const remoteBot={...bot,activeEnvironmentId:'env-remote-new'};
  useApp.setState({bots:{lab:remoteBot}});
  useApp.setState({tasks:[structuredClone({...original,gateScript:'exit 0'})]});
  await render(h(LiveRoutine,{bot:remoteBot,task:{...original,gateScript:'exit 0'}}));
  const edit=document.querySelector('[aria-label="Edit advanced options"]');
  if(edit)await click(edit);
  assert.ok(field('Gate script'));
  assert.equal(button('Test gate'),undefined);
  useApp.setState({bots:{lab:savedBot}});
 }finally{
  useApp.setState({machines:null});
  resetT3Features({});
 }
});

test("a routine on another machine reads that machine's projection and opens the scoped thread", async () => {
  const task = { ...original, id: "shared-id", threadId: "same", threadMode: "continue", environmentId: "env-remote" };
  const key = r.routineThreadKey(task);
  const remote = r.environmentT3("env-remote");
  const remoteReads = [];
  remote.call = async (method, payload) => {
    remoteReads.push([method, payload.threadId]);
    return { messages: [{ id: "m", runId: "r", scheduledTaskId: task.id }], runs: [{ id: "r", status: "completed" }], turnItems: [{ type: "assistant_message", runId: "r", text: "Remote report" }] };
  };
  const remoteBot = { ...bot, activeEnvironmentId: task.environmentId };
  const [report] = await r.readRoutineReports(remoteBot, [task], { [key]: own(key), same: own("same", { archivedAt: "yesterday" }) });
  assert.equal(report.summary, "Remote report");
  assert.equal(report.threadId, "environment:env-remote:same");
  assert.deepEqual(remoteReads, [["orchestration.getThreadProjection", "same"]]);
  assert.deepEqual(calls, []);
});

test('in-progress routine runs parse optional lastRunInProgress, follow T3 precedence, disable Test/moves and reload history & reports on completion', async () => {
  assert.equal('lastRunInProgress' in r.parseRoutineTask(original), false, 'older servers omitting lastRunInProgress parse cleanly');
  assert.equal(r.parseRoutineTask({ ...original, lastRunInProgress: true }).lastRunInProgress, true);
  assert.equal(r.parseRoutineTask({ ...original, lastRunInProgress: false }).lastRunInProgress, false);
  assert.equal('lastRunInProgress' in r.parseRoutineTask({ ...original, lastRunInProgress: 'yes' }), false, 'non-boolean values are ignored');

  // Precedence matching T3 reportedScheduledRunStatus.
  assert.equal(r.reportedRoutineRunStatus({ lastRunStatus: 'succeeded', lastRunInProgress: true }), 'running');
  assert.equal(r.isRoutineRunning({ lastRunStatus: 'succeeded', lastRunInProgress: true }), true);
  assert.equal(r.reportedRoutineRunStatus({ lastRunStatus: 'succeeded', lastRunQueued: true, lastRunInProgress: true }), 'queued');
  assert.equal(r.isRoutineRunning({ lastRunStatus: 'succeeded', lastRunQueued: true, lastRunInProgress: true }), false);
  assert.equal(r.reportedRoutineRunStatus({ lastRunStatus: 'succeeded', lastRunInProgress: false }), 'succeeded');
  assert.equal(r.reportedRoutineRunStatus({ lastRunStatus: 'failed', lastRunInProgress: true }), 'failed');
  assert.equal(r.reportedRoutineRunStatus({ lastRunStatus: 'never', lastRunInProgress: true }), 'never');
  assert.equal(r.reportedRoutineRunStatus({ lastRunStatus: 'running', lastRunQueued: true }), 'running');

  const inProgressTask = { ...original, id: 'routine-in-progress', enabled: true, threadId: 'thread', threadMode: 'continue', lastRunStatus: 'succeeded', lastRunInProgress: true };
  const input = r.routineInput({ task: inProgressTask, bot, title: inProgressTask.title, prompt: inProgressTask.prompt, schedule: inProgressTask.schedule, commandId: 'inprog-1' });
  assert.equal('lastRunInProgress' in input, false);
  const saved = r.routineSaveInput(r.parseRoutineTask(inProgressTask), { title: 'Renamed' });
  assert.equal('lastRunInProgress' in saved, false);

  // RoutineRow displays "Running · " for succeeded+lastRunInProgress, "Queued · " when queued also set, and higher-precedence states win.
  await render(h(RoutineRow, { task: inProgressTask, onOpen() {} }));
  assert.match(host.textContent, /Running · Weekdays/);
  assert.equal(host.querySelector('.text-danger'), null);
  assert.equal(host.querySelector('.text-attention'), null);

  await render(h(RoutineRow, { task: { ...inProgressTask, lastRunQueued: true }, onOpen() {} }));
  assert.match(host.textContent, /Queued · Weekdays/);
  assert.doesNotMatch(host.textContent, /Running · /);

  await render(h(RoutineRow, { task: { ...inProgressTask, lastRunInProgress: false }, onOpen() {} }));
  assert.doesNotMatch(host.textContent, /Running · /);
  assert.doesNotMatch(host.textContent, /Queued · /);

  await render(h(RoutineRow, { task: { ...inProgressTask, enabled: false }, onOpen() {} }));
  assert.match(host.textContent, /Paused · Weekdays/);
  assert.doesNotMatch(host.textContent, /Running · /);

  // RoutineDetail disables Test ("Running…") and move controls while lastRunInProgress=true, and reloads History when it flips false.
  let historyReads = 0;
  let historyRows = [{ id: 'execution:thread:run-ip', taskId: inProgressTask.id, at: '2026-10-30T08:00:00Z', status: 'running', trigger: 'scheduled', threadId: 'thread', runId: 'run-ip', source: 'execution' }];
  globalThis.fetch = async (url) => {
    if (String(url).startsWith('/api/routine-history?task=')) {
      historyReads += 1;
      return new Response(JSON.stringify({ rows: historyRows, observingSince: '2026-01-01T00:00:00Z', incomplete: false, observing: true }), { status: 200, headers: { 'content-type': 'application/json' } });
    }
    return new Response('{}', { status: 404 });
  };
  await render(h(RoutineDetail, { bot, task: inProgressTask, onBack() {}, onEdit() {} }));
  const runningTestBtn = [...document.querySelectorAll('button')].find((el) => el.textContent.trim() === 'Running…');
  assert.ok(runningTestBtn && runningTestBtn.disabled, 'Test button shows Running… and is disabled while lastRunInProgress=true');
  assert.match(host.textContent, /A run is in progress\. You can move it when the run finishes\./);
  assert.equal(historyReads, 1);

  // When queued takes precedence, it is not treated as running.
  await render(h(RoutineDetail, { bot, task: { ...inProgressTask, lastRunQueued: true }, onBack() {}, onEdit() {} }));
  const queuedTestBtn = [...document.querySelectorAll('button')].find((el) => el.textContent.trim() === 'Test');
  assert.ok(queuedTestBtn && !queuedTestBtn.disabled, 'queued precedence does not disable Test as running');
  assert.equal(historyReads, 2);

  // Flipping back to in-progress then false reloads history without any change to lastRunAt/lastRunStatus/runCount.
  await render(h(RoutineDetail, { bot, task: inProgressTask, onBack() {}, onEdit() {} }));
  assert.equal(historyReads, 3);
  historyRows = [{ id: 'execution:thread:run-ip', taskId: inProgressTask.id, at: '2026-10-30T08:00:00Z', status: 'completed', trigger: 'scheduled', threadId: 'thread', runId: 'run-ip', source: 'execution' }];
  await render(h(RoutineDetail, { bot, task: { ...inProgressTask, lastRunInProgress: false }, onBack() {}, onEdit() {} }));
  assert.equal(historyReads, 4, 'flipping lastRunInProgress true -> false reloads routine history');
  const finishedTestBtn = [...document.querySelectorAll('button')].find((el) => el.textContent.trim() === 'Test');
  assert.ok(finishedTestBtn && !finishedTestBtn.disabled);

  // routineReports: cache key tracks lastRunInProgress, reports running before thread resolves, and refreshes when it flips false.
  const newThreadTask = { ...original, id: 'routine-new-inprog', threadId: null, threadMode: 'new_thread', runCount: 1, lastRunAt: '2026-11-21T03:30:00Z', lastRunStatus: 'succeeded', lastRunInProgress: true };
  assert.notEqual(
    r.reportKey(newThreadTask, undefined),
    r.reportKey({ ...newThreadTask, lastRunInProgress: false }, undefined),
    'reportKey changes when lastRunInProgress flips true -> false',
  );
  assert.notEqual(
    r.reportKey(newThreadTask, undefined),
    r.reportKey({ ...newThreadTask, lastRunQueued: true }, undefined),
    'reportKey distinguishes queued vs running',
  );
  globalThis.fetch = async () => new Response(JSON.stringify({ rows: [], observingSince: '2026-11-01T00:00:00Z', incomplete: true, observing: true }), { status: 200, headers: { 'content-type': 'application/json' } });
  const runningReports = await r.readRoutineReports(bot, [newThreadTask], {});
  assert.deepEqual(runningReports.map((item) => [item.state, item.summary]), [['running', 'Running in a new conversation.']]);

  globalThis.fetch = async () => new Response(JSON.stringify({ rows: [{ id: 'execution:new-ip:run-ip', taskId: newThreadTask.id, at: '2026-11-21T03:30:01Z', status: 'completed', trigger: 'scheduled', threadId: 'new-ip', runId: 'run-ip', source: 'execution' }], observingSince: '2026-11-01T00:00:00Z', incomplete: true, observing: true }), { status: 200, headers: { 'content-type': 'application/json' } });
  transport = async (tag) => tag === 'orchestration.getThreadProjection'
    ? { messages: [{ id: 'msg-ip', runId: 'run-ip', scheduledTaskId: newThreadTask.id }], runs: [{ id: 'run-ip', status: 'completed', completedAt: '2026-11-21T03:30:20Z' }], turnItems: [{ type: 'assistant_message', runId: 'run-ip', text: 'Done after in-progress.' }] }
    : {};
  const finishedReports = await r.readRoutineReports(bot, [{ ...newThreadTask, lastRunInProgress: false }], {});
  assert.deepEqual(finishedReports.map((item) => [item.threadId, item.state, item.summary]), [['new-ip', 'finished', 'Done after in-progress.']]);
  globalThis.fetch = async () => new Response('{}', { status: 404 });
});

test('chat reports and RoutineRow never misclassify lagging post-completion or previous-turn states as final', async () => {
  // 1. Bound routine whose previous turn failed: while a new run is in progress, report shows running (not old failure),
  //    unless the current dispatch itself is waiting for user input.
  const boundTask = { ...original, id: 'routine-bound-retry', enabled: true, threadId: R + 'retry', threadMode: 'continue', runCount: 2, lastRunAt: '2026-11-22T04:00:00Z', lastRunStatus: 'succeeded', lastRunInProgress: true };
  transport = async (tag) => tag === 'orchestration.getThreadProjection'
    ? {
        messages: [{ id: 'msg-prev', runId: 'run-prev', scheduledTaskId: boundTask.id }],
        runs: [{ id: 'run-prev', status: 'failed', requestedAt: '2026-11-22T03:00:00Z', completedAt: '2026-11-22T03:00:20Z' }],
        turnItems: [],
      }
    : {};
  const failedShell = own(boundTask.threadId, { status: 'failed', latestRunId: 'run-prev', latestRunCompletedAt: '2026-11-22T03:00:20Z' });
  const runningOverOldFailure = await r.readRoutineReport(boundTask, failedShell);
  assert.equal(runningOverOldFailure?.state, 'running');
  assert.equal(runningOverOldFailure?.summary, 'Running now, in its conversation.');

  // Waiting for input on the current dispatch still wins over generic running.
  transport = async (tag) => tag === 'orchestration.getThreadProjection'
    ? {
        messages: [{ id: 'msg-cur', runId: 'run-cur', scheduledTaskId: boundTask.id }],
        runs: [{ id: 'run-cur', status: 'waiting', requestedAt: '2026-11-22T04:00:00Z', startedAt: '2026-11-22T04:00:01Z' }],
        turnItems: [],
      }
    : {};
  const waitingShell = own(boundTask.threadId, { status: 'waiting', latestRunId: 'run-cur', pendingRuntimeRequest: { id: 'req-cur', kind: 'approval', blocking: true } });
  const waitingCurrent = await r.readRoutineReport(boundTask, waitingShell);
  assert.equal(waitingCurrent?.state, 'waiting');

  // 2. New-thread task already resolved in latestThreads while running: when lastRunInProgress flips false,
  //    a lagging 'running' projection must NOT be cached as final so the subsequent retry picks up 'finished'.
  const lagNew = { ...original, id: 'routine-lag-complete', threadId: null, threadMode: 'new_thread', runCount: 1, lastRunAt: '2026-11-22T05:00:00Z', lastRunStatus: 'succeeded', lastRunInProgress: true };
  let historyPhase: 'running' | 'completed' = 'running';
  let projPhase: 'running' | 'completed' = 'running';
  globalThis.fetch = async () => new Response(JSON.stringify({
    rows: [{ id: 'execution:new-lag:run-lag', taskId: lagNew.id, at: '2026-11-22T05:00:01Z', status: historyPhase, trigger: 'scheduled', threadId: 'new-lag', runId: 'run-lag', source: 'execution' }],
    observingSince: '2026-11-01T00:00:00Z', incomplete: true, observing: true,
  }), { status: 200, headers: { 'content-type': 'application/json' } });
  transport = async (tag) => tag === 'orchestration.getThreadProjection'
    ? {
        messages: [{ id: 'msg-lag', runId: 'run-lag', scheduledTaskId: lagNew.id }],
        runs: [{ id: 'run-lag', status: projPhase, requestedAt: '2026-11-22T05:00:00Z', startedAt: '2026-11-22T05:00:01Z' }],
        turnItems: projPhase === 'completed' ? [{ type: 'assistant_message', runId: 'run-lag', text: 'Caught up report.' }] : [],
      }
    : {};
  const whileRunning = await r.readRoutineReport(lagNew);
  assert.equal(whileRunning?.state, 'running');
  // Task flips to lastRunInProgress: false before projection settles.
  const afterFlip = { ...lagNew, lastRunInProgress: false };
  const laggingRead = await r.readRoutineReport(afterFlip);
  assert.equal(laggingRead?.state, 'running');
  // Both history and projection settle: the next read must NOT return a cached 'running' report.
  historyPhase = 'completed';
  projPhase = 'completed';
  const settledRead = await r.readRoutineReport(afterFlip);
  assert.equal(settledRead?.state, 'finished');
  assert.equal(settledRead?.summary, 'Caught up report.');

  // 3. refreshRoutineRuns keeps routineRunsStale=true when /latest lags completion with an active status,
  //    then clears it once a terminal status arrives.
  const lagTask = { ...original, id: 'task-latest-lag', enabled: true, lastRunAt: '2026-11-22T06:00:00Z', lastRunStatus: 'succeeded', lastRunInProgress: true };
  useApp.setState({ tasks: [lagTask], routineRuns: {}, routineRunsStale: {} });
  let latestStatus = 'running';
  globalThis.fetch = async () => new Response(JSON.stringify({
    tasks: { 'task-latest-lag': { threadId: 't-lag', runId: 'r-lag', at: '2026-11-22T06:00:01Z', status: latestStatus, consecutiveFailures: latestStatus === 'failed' ? 3 : 0 } },
  }), { status: 200, headers: { 'content-type': 'application/json' } });
  await r.refreshRoutineRuns(['task-latest-lag']);
  assert.equal(useApp.getState().routineRunsStale['task-latest-lag'], undefined);
  useApp.setState({ tasks: [{ ...lagTask, lastRunInProgress: false }] });
  await r.refreshRoutineRuns(['task-latest-lag']);
  assert.equal(useApp.getState().routineRunsStale['task-latest-lag'], true, 'lagging active ref stays stale after completion so Details keeps retrying');
  latestStatus = 'failed';
  await r.refreshRoutineRuns(['task-latest-lag']);
  assert.equal(useApp.getState().routineRunsStale['task-latest-lag'], undefined);
  assert.equal(useApp.getState().routineRuns['task-latest-lag']?.status, 'failed');
  assert.equal(useApp.getState().routineRuns['task-latest-lag']?.consecutiveFailures, 3);

  // 4. RoutineRow prioritizes Running over stale/old failed refs, and preserves direct dispatch failure when stale.
  useApp.setState({
    tasks: [boundTask],
    routineRuns: { [boundTask.id]: { threadId: boundTask.threadId, runId: 'run-prev', at: '2026-11-22T03:00:00Z', status: 'failed', consecutiveFailures: 3 } },
    routineRunsStale: { [boundTask.id]: true },
    threads: { [boundTask.threadId]: failedShell },
  } as any);
  await render(h(RoutineRow, { task: boundTask, onOpen() {} }));
  assert.match(host.textContent, /Running · Weekdays/);
  assert.doesNotMatch(host.textContent, /Run state unavailable|Failed/);

  // Even before stale flips true, an older knownRun must not paint Failed during a new running dispatch.
  useApp.setState({ routineRunsStale: {} });
  await render(h(RoutineRow, { task: boundTask, onOpen() {} }));
  assert.match(host.textContent, /Running · Weekdays/);
  assert.doesNotMatch(host.textContent, /Failed/);

  // A direct dispatch failure stays visible even when the old execution ref is marked stale.
  const dispatchFailedTask = { ...boundTask, lastRunStatus: 'failed', lastRunInProgress: false };
  useApp.setState({ tasks: [dispatchFailedTask], routineRunsStale: { [boundTask.id]: true } });
  await render(h(RoutineRow, { task: dispatchFailedTask, onOpen() {} }));
  assert.match(host.textContent, /Failed · Weekdays/);
  assert.doesNotMatch(host.textContent, /Run state unavailable/);

  // 5. Fresh terminal projection overrides a lagging shell's running status or blocking approval request,
  //    while a non-blocking post-run card still reports waiting.
  const settledTask = { ...original, id: 'routine-shell-lag', enabled: true, threadId: R + 'shell-lag', threadMode: 'continue', runCount: 1, lastRunAt: '2026-11-22T07:00:00Z', lastRunStatus: 'succeeded' };
  transport = async (tag) => tag === 'orchestration.getThreadProjection'
    ? {
        messages: [{ id: 'msg-sl', runId: 'run-sl', scheduledTaskId: settledTask.id }],
        runs: [{ id: 'run-sl', status: 'completed', requestedAt: '2026-11-22T07:00:00Z', completedAt: '2026-11-22T07:00:20Z' }],
        turnItems: [{ type: 'assistant_message', runId: 'run-sl', text: 'Finished despite lagging shell.' }],
      }
    : {};
  const laggingWaitingShell = own(settledTask.threadId, { status: 'waiting', latestRunId: 'run-sl', pendingRuntimeRequest: { id: 'req-old', kind: 'approval', blocking: true } });
  const fromLaggingWaiting = await r.readRoutineReport(settledTask, laggingWaitingShell);
  assert.equal(fromLaggingWaiting?.state, 'finished');
  assert.equal(fromLaggingWaiting?.summary, 'Finished despite lagging shell.');

  const laggingRunningShell = own(settledTask.threadId, { status: 'running', latestRunId: 'run-sl', latestRunCompletedAt: null });
  const fromLaggingRunning = await r.readRoutineReport(settledTask, laggingRunningShell);
  assert.equal(fromLaggingRunning?.state, 'finished');
  assert.equal(fromLaggingRunning?.summary, 'Finished despite lagging shell.');

  const postRunCardShell = own(settledTask.threadId, { status: 'completed', latestRunId: 'run-sl', pendingRuntimeRequest: { id: 'card-1', kind: 'user_input', blocking: false } });
  const fromPostRunCard = await r.readRoutineReport(settledTask, postRunCardShell);
  assert.equal(fromPostRunCard?.state, 'waiting');

  // 5b. When the task is already terminal and the FIRST read still sees an active projection with a
  //     blocking approval request, do NOT cache 'waiting' as final so a subsequent retry observes completion.
  const waitingLagTask = { ...original, id: 'routine-wait-lag', enabled: true, threadId: R + 'wait-lag', threadMode: 'continue', runCount: 1, lastRunAt: '2026-11-22T07:30:00Z', lastRunStatus: 'succeeded', lastRunInProgress: false };
  const waitingLagShell = own(waitingLagTask.threadId, { status: 'waiting', latestRunId: 'run-wl', pendingRuntimeRequest: { id: 'req-wl', kind: 'approval', blocking: true } });
  let wlPhase: 'waiting' | 'completed' = 'waiting';
  transport = async (tag) => tag === 'orchestration.getThreadProjection'
    ? {
        messages: [{ id: 'msg-wl', runId: 'run-wl', scheduledTaskId: waitingLagTask.id }],
        runs: [{ id: 'run-wl', status: wlPhase, requestedAt: '2026-11-22T07:30:00Z', ...(wlPhase === 'completed' ? { completedAt: '2026-11-22T07:30:20Z' } : {}) }],
        turnItems: wlPhase === 'completed' ? [{ type: 'assistant_message', runId: 'run-wl', text: 'Approved and finished.' }] : [],
      }
    : {};
  const firstLagWait = await r.readRoutineReport(waitingLagTask, waitingLagShell);
  assert.equal(firstLagWait?.state, 'waiting');
  wlPhase = 'completed';
  // Same task + same lagging shell (same reportKey): must NOT hit a cached 'waiting' entry.
  const retryAfterWait = await r.readRoutineReport(waitingLagTask, waitingLagShell);
  assert.equal(retryAfterWait?.state, 'finished');
  assert.equal(retryAfterWait?.summary, 'Approved and finished.');

  // 6. refreshRoutineRuns marks lagging active refs stale for BOTH omitted lastRunInProgress (succeeded)
  //    when never observed running AND failed tasks, then clears once terminal.
  const omittedDone = { ...original, id: 'task-omitted-done', enabled: true, lastRunAt: '2026-11-22T08:00:00Z', lastRunStatus: 'succeeded' };
  const failedDone = { ...original, id: 'task-failed-done', enabled: true, lastRunAt: '2026-11-22T08:00:00Z', lastRunStatus: 'failed' };
  useApp.setState({ tasks: [omittedDone, failedDone], routineRuns: {}, routineRunsStale: {} });
  globalThis.fetch = async () => new Response(JSON.stringify({
    tasks: {
      'task-omitted-done': { threadId: 't-o', runId: 'r-o', at: '2026-11-22T08:00:01Z', status: 'waiting', consecutiveFailures: 0 },
      'task-failed-done': { threadId: 't-f', runId: 'r-f', at: '2026-11-22T08:00:01Z', status: 'running', consecutiveFailures: 0 },
    },
  }), { status: 200, headers: { 'content-type': 'application/json' } });
  await r.refreshRoutineRuns(['task-omitted-done', 'task-failed-done']);
  assert.equal(useApp.getState().routineRunsStale['task-omitted-done'], true, 'omitted lastRunInProgress after completion keeps active ref stale');
  assert.equal(useApp.getState().routineRunsStale['task-failed-done'], true, 'failed reported status keeps active ref stale');

  globalThis.fetch = async () => new Response(JSON.stringify({
    tasks: {
      'task-omitted-done': { threadId: 't-o', runId: 'r-o', at: '2026-11-22T08:00:01Z', status: 'completed', consecutiveFailures: 0 },
      'task-failed-done': { threadId: 't-f', runId: 'r-f', at: '2026-11-22T08:00:01Z', status: 'failed', consecutiveFailures: 1 },
    },
  }), { status: 200, headers: { 'content-type': 'application/json' } });
  await r.refreshRoutineRuns(['task-omitted-done', 'task-failed-done']);
  assert.equal(useApp.getState().routineRunsStale['task-omitted-done'], undefined);
  assert.equal(useApp.getState().routineRunsStale['task-failed-done'], undefined);
  globalThis.fetch = async () => new Response('{}', { status: 404 });
});

test('Details folds only finished one-shots and keeps their routine pages reachable', async () => {
  const once = { ...original, schedule: { type: 'once', runAt: original.lastRunAt }, runCount: 1 };
  const tasks = [
    { ...once, id: 'finished', title: 'Sent reminder' },
    { ...original, id: 'paused', title: 'Paused weekdays' },
    { ...once, id: 'pending', title: 'Future reminder', enabled: true },
    { ...once, id: 'blocked', title: 'Policy check', blockedByPolicy: 'Policy' },
    { ...once, id: 'unused', title: 'Never fired', runCount: 0, lastRunAt: null, lastRunStatus: null },
    { ...once, id: 'failed', title: 'Dispatch failed', lastRunStatus: 'failed' },
    { ...once, id: 'running', title: 'In progress', lastRunInProgress: true },
    { ...once, id: 'queued', title: 'In queue', lastRunQueued: true },
    { ...once, id: 'second', title: 'Second reminder', lastRunStatus: 'completed' },
  ];
  useApp.setState({ tasks, routineRuns: {}, routineRunsStale: {} });
  await render(h(Details, { bot: { ...bot, shape: 'blob', color: 'blue' }, threadId: null }));
  const names = () => [...host.querySelectorAll('[role="switch"][aria-label^="Routine enabled: "]')]
    .map(el => el.getAttribute('aria-label').slice('Routine enabled: '.length));
  const visible = ['Paused weekdays', 'Future reminder', 'Policy check', 'Never fired', 'Dispatch failed', 'In progress', 'In queue'];
  assert.deepEqual(names(), visible);
  const toggle = button('Completed (2)');
  assert.equal(toggle?.getAttribute('aria-expanded'), 'false');
  await click(toggle);
  assert.equal(toggle.getAttribute('aria-expanded'), 'true');
  assert.deepEqual(names(), [...visible, 'Sent reminder', 'Second reminder']);
  // T3 turned these off after they ran; nobody paused them.
  assert.match(host.querySelector('[data-completed-routines]').textContent, /Completed · Once/);
  assert.doesNotMatch(host.querySelector('[data-completed-routines]').textContent, /Paused/);
  await click(toggle);
  assert.deepEqual(names(), visible);
  await click(toggle);
  await click([...host.querySelectorAll('button')].find(el => el.textContent.startsWith('Sent reminder')));
  assert.ok(button('Edit in chat'));
});

test('Details waits for the task stream before offering an empty routine list', async () => {
  useApp.setState({ tasks: [], tasksLoaded: false });
  await render(h(Details, { bot: { ...bot, shape: 'blob', color: 'blue' }, threadId: null }));
  assert.match(host.querySelector('.routine-section [role="status"]')?.textContent ?? '', /Loading/);
  assert.doesNotMatch(host.textContent, /Routines are recurring/);
  await act(async () => useApp.setState({ tasksLoaded: true }));
  assert.match(host.textContent, /Routines are recurring/);
  assert.equal(button('Completed (0)'), undefined);
});

test('the phone Routines page folds quiet passes and brings re-enabled reminders back', async () => {
  const task = { ...original, id: 'quiet-once', schedule: { type: 'once', runAt: original.lastRunAt } };
  const run = { threadId: 'quiet-thread', runId: 'quiet-run', at: task.lastRunAt, status: 'passed' };
  globalThis.fetch = async url => String(url).startsWith('/api/routine-history/latest')
    ? Response.json({ tasks: { [task.id]: run } }) : new Response('{}', { status: 404 });
  useApp.setState({ tasks: [task], routineRuns: {}, routineRunsStale: {} });
  await render(h(Details, { bot: { ...bot, shape: 'blob', color: 'blue' }, threadId: null }));
  await click(host.querySelector('.profile-actions button'));
  assert.equal(button('Completed (1)')?.getAttribute('aria-expanded'), 'false');
  assert.doesNotMatch(host.textContent, /Check example/);
  await act(async () => useApp.setState({ tasks: [{ ...task, enabled: true }] }));
  assert.match(host.textContent, /Check example/);
  assert.equal(button('Completed (1)'), undefined);
});

test('isCompletedOneShotRoutine separates completed one-shots from recurring, pending, and actionable tasks', () => {
  const baseOnce = {
    ...original,
    id: 'once-done',
    title: 'Send recap once',
    enabled: false,
    schedule: { type: 'once' as const, runAt: '2026-11-20T09:00:00Z' },
    runCount: 1,
    lastRunAt: '2026-11-20T09:00:02Z',
    lastRunStatus: 'succeeded',
  };
  assert.equal(r.isCompletedOneShotRoutine(baseOnce), true);
  assert.equal(r.isCompletedOneShotRoutine({ ...baseOnce, enabled: true }), false);
  assert.equal(r.isCompletedOneShotRoutine({ ...baseOnce, runCount: 0, lastRunAt: null }), false);
  assert.equal(r.isCompletedOneShotRoutine({ ...baseOnce, lastRunStatus: 'failed' }), false);
  assert.equal(r.isCompletedOneShotRoutine({ ...baseOnce, lastRunInProgress: true }), false);
  assert.equal(r.isCompletedOneShotRoutine({ ...baseOnce, lastRunQueued: true }), false);
  assert.equal(r.isCompletedOneShotRoutine({ ...baseOnce, blockedByPolicy: 'Policy' }), false);
  assert.equal(r.isCompletedOneShotRoutine(baseOnce, { actionable: true }), false);
  // Paused recurring routines stay in the main list.
  assert.equal(r.isCompletedOneShotRoutine({ ...original, enabled: false, runCount: 5, lastRunAt: '2026-11-20T09:00:02Z', lastRunStatus: 'succeeded' }), false);
  assert.equal(r.isCompletedOneShotRoutine({ ...baseOnce, schedule: { type: 'interval', everyMs: 3_600_000 } }), false);
});

test('DetailsRoutinesTab collapses completed one-shots, keeps actionable items visible, and clears completed on confirm', async () => {
  const recurringPaused = { ...original, id: 'rec-paused', title: 'Weekly digest', enabled: false, runCount: 3, lastRunAt: '2026-11-20T08:00:00Z', lastRunStatus: 'succeeded' };
  const failedOnce = { ...original, id: 'once-failed', title: 'Failed one-shot', enabled: false, schedule: { type: 'once' as const, runAt: '2026-11-20T09:00:00Z' }, runCount: 1, lastRunAt: '2026-11-20T09:00:01Z', lastRunStatus: 'failed' };
  const attentionOnce = { ...original, id: 'once-attn', title: 'Waiting one-shot', enabled: false, threadId: 't-attn', schedule: { type: 'once' as const, runAt: '2026-11-20T09:30:00Z' }, runCount: 1, lastRunAt: '2026-11-20T09:30:01Z', lastRunStatus: 'succeeded' };
  const doneOnceA = { ...original, id: 'once-done-a', title: 'One-off A', enabled: false, schedule: { type: 'once' as const, runAt: '2026-11-19T09:00:00Z' }, runCount: 1, lastRunAt: '2026-11-19T09:00:02Z', lastRunStatus: 'succeeded' };
  const doneOnceB = { ...original, id: 'once-done-b', title: 'One-off B', enabled: false, schedule: { type: 'once' as const, runAt: '2026-11-19T10:00:00Z' }, runCount: 1, lastRunAt: '2026-11-19T10:00:02Z', lastRunStatus: 'succeeded' };
  const allTasks = [recurringPaused, failedOnce, attentionOnce, doneOnceA, doneOnceB];

  useApp.setState({
    tasks: allTasks,
    routineRuns: {
      'once-attn': { threadId: 't-attn', runId: 'run-attn', at: '2026-11-20T09:30:05Z', status: 'waiting', consecutiveFailures: 0 },
    },
    routineRunsStale: {},
    threads: {
      't-attn': {
        threadId: 't-attn',
        projectId: 'p1',
        title: 'Waiting one-shot',
        status: 'waiting',
        latestRunId: 'run-attn',
        pendingRuntimeRequest: { id: 'req-1', kind: 'approval', blocking: true },
        archivedAt: null,
        updatedAt: '2026-11-20T09:30:05Z',
      },
    },
    threadData: {},
    previews: {},
  } as any);

  const opened: string[] = [];
  const deleted: string[] = [];
  transport = async (tag, payload: any) => {
    if (tag === 'scheduledTasks.delete') {
      deleted.push(payload.id);
      return { id: payload.id };
    }
    return {};
  };

  await render(h(DetailsRoutinesTab, {
    bot,
    tasks: allTasks,
    onOpenRoutine: (id: string) => opened.push(id),
    onCreate() {},
    routinesOnly: false,
  }));

  // Active list shows paused recurring, failed one-shot, and needs-attention one-shot; completed one-shots stay collapsed.
  const activeBox = host.querySelector('[data-active-routines]');
  assert.ok(activeBox);
  assert.match(activeBox.textContent ?? '', /Weekly digest/);
  assert.match(activeBox.textContent ?? '', /Failed one-shot/);
  assert.match(activeBox.textContent ?? '', /Waiting one-shot/);
  assert.doesNotMatch(host.textContent ?? '', /One-off A|One-off B/);

  const disclosureBtn = [...host.querySelectorAll('button')].find((b) => /Completed \(2\)/.test(b.textContent ?? ''));
  assert.ok(disclosureBtn, 'expected Completed (2) disclosure toggle');
  assert.equal(disclosureBtn.getAttribute('aria-expanded'), 'false');

  // Expand disclosure and open one completed row.
  await click(disclosureBtn);
  assert.equal(disclosureBtn.getAttribute('aria-expanded'), 'true');
  assert.match(host.textContent ?? '', /One-off A/);
  assert.match(host.textContent ?? '', /One-off B/);
  const rowBtn = [...host.querySelectorAll('button')].find((b) => /One-off A/.test(b.textContent ?? ''));
  assert.ok(rowBtn);
  await click(rowBtn);
  assert.deepEqual(opened, ['once-done-a']);

  // Clear completed asks for confirmation; cancel keeps tasks intact.
  const clearBtn = [...host.querySelectorAll('button')].find((b) => b.textContent?.trim() === 'Clear completed');
  assert.ok(clearBtn);
  await click(clearBtn);
  assert.match(host.textContent ?? '', /Delete 2 completed one-shot routines\?/);
  const cancelBtn = [...host.querySelectorAll('button')].find((b) => b.textContent?.trim() === 'Cancel');
  assert.ok(cancelBtn);
  await click(cancelBtn);
  assert.deepEqual(deleted, []);

  // Confirm deletes only the two completed one-shots, leaving active/paused/failed/attention tasks untouched.
  await click(clearBtn);
  const confirmBtn = [...host.querySelectorAll('button')].find((b) => b.textContent?.trim() === 'Delete completed');
  assert.ok(confirmBtn);
  await click(confirmBtn);
  assert.deepEqual(deleted, ['once-done-a', 'once-done-b']);
  assert.deepEqual(useApp.getState().tasks.map((task: any) => task.id), ['rec-paused', 'once-failed', 'once-attn']);
});

test('isFrequentContinueRoutine enforces the 6h boundary, legacy fallback threadMode, and schedule/mode exclusions', () => {
  const SIX_H = 6 * 60 * 60 * 1000;
  // Included: continue (explicit or omitted on a bound thread) with 0 < everyMs <= 6h.
  assert.equal(r.isFrequentContinueRoutine({ threadId: 't1', threadMode: 'continue', schedule: { type: 'interval', everyMs: 30_000 } }), true);
  assert.equal(r.isFrequentContinueRoutine({ threadId: 't1', threadMode: 'continue', schedule: { type: 'interval', everyMs: SIX_H } }), true);
  assert.equal(r.isFrequentContinueRoutine({ threadId: 't1', schedule: { type: 'interval', everyMs: 3_600_000 } }), true);
  // Excluded: > 6h, non-positive/non-finite, unbound omitted threadMode (resolves to new_thread), fresh_session, new_thread, non-interval.
  assert.equal(r.isFrequentContinueRoutine({ threadId: 't1', threadMode: 'continue', schedule: { type: 'interval', everyMs: SIX_H + 1 } }), false);
  assert.equal(r.isFrequentContinueRoutine({ threadId: 't1', threadMode: 'continue', schedule: { type: 'interval', everyMs: 0 } }), false);
  assert.equal(r.isFrequentContinueRoutine({ threadId: 't1', threadMode: 'continue', schedule: { type: 'interval', everyMs: -1000 } }), false);
  assert.equal(r.isFrequentContinueRoutine({ threadId: 't1', threadMode: 'continue', schedule: { type: 'interval', everyMs: Number.NaN } }), false);
  assert.equal(r.isFrequentContinueRoutine({ threadId: null, schedule: { type: 'interval', everyMs: 3_600_000 } }), false);
  assert.equal(r.isFrequentContinueRoutine({ threadId: 't1', threadMode: 'new_thread', schedule: { type: 'interval', everyMs: 3_600_000 } }), false);
  assert.equal(r.isFrequentContinueRoutine({ threadId: 't1', threadMode: 'fresh_session', schedule: { type: 'interval', everyMs: 3_600_000 } }), false);
  assert.equal(r.isFrequentContinueRoutine({ threadId: 't1', threadMode: 'continue', schedule: { type: 'fixed_time', timeOfDay: '09:00' } }), false);
  assert.equal(r.isFrequentContinueRoutine({ threadId: 't1', threadMode: 'continue', schedule: { type: 'once', runAt: '2026-12-30T09:00:00Z' } }), false);
  assert.equal(r.isFrequentContinueRoutine({ threadId: 't1', threadMode: 'continue', schedule: { type: 'webhook', signature: null } }), false);
});

test('frequent interval routines in continue mode show a calm guardrail under Start fresh each run', async () => {
  const SIX_H = 6 * 60 * 60 * 1000;
  const activeChatAtBoundary = {
    ...original,
    id: 'routine-chat-6h',
    enabled: true,
    threadId: bot.mainThreadId,
    // Omit threadMode to exercise legacy continue fallback on bound tasks.
    schedule: { type: 'interval' as const, everyMs: SIX_H },
  };
  useApp.setState({
    tasks: [structuredClone(activeChatAtBoundary)],
    threads: { [bot.mainThreadId]: { id: bot.mainThreadId, projectId: 'project', title: 'Main', latestRunId: 'run-1' } as any },
    runtimeFeatures: { ...useApp.getState().runtimeFeatures, scheduledTaskThreadModes: true },
  });
  transport = async (_tag, payload) => {
    const next = { ...useApp.getState().tasks[0], ...payload };
    useApp.setState({ tasks: [next] });
    return { task: next };
  };

  await render(h(LiveRoutine, { bot, task: activeChatAtBoundary }));
  const note = host.querySelector('#routine-fresh-note');
  const toggle = host.querySelector('[role="switch"][aria-labelledby="routine-fresh-label"]');
  assert.ok(note && toggle);
  assert.equal(toggle.getAttribute('aria-describedby'), 'routine-fresh-note');
  assert.equal(note.getAttribute('role'), null);
  assert.equal(note.getAttribute('aria-live'), null);
  assert.match(note.className, /border-accent/);
  assert.match(note.className, /text-fg/);
  assert.equal(note.textContent, 'Each run re-reads the conversation. Frequent runs can use more tokens over time. Start fresh each run to limit this.');

  // Paused routine in its own conversation also shows the guardrail (Test still runs paused routines).
  await act(async () => {
    useApp.setState({ tasks: [{ ...activeChatAtBoundary, enabled: false, threadId: 'own-thread', threadMode: 'continue', schedule: { type: 'interval', everyMs: 60 * 60 * 1000 } }] });
  });
  assert.equal(host.querySelector('#routine-fresh-note')?.textContent, 'Each run re-reads the conversation. Frequent runs can use more tokens over time. Start fresh each run to limit this.');

  // Toggling Start fresh each run ON clears the guardrail and visual emphasis immediately.
  await click(host.querySelector('[role="switch"][aria-labelledby="routine-fresh-label"]'));
  const freshEl = host.querySelector('#routine-fresh-note');
  assert.match(freshEl?.textContent ?? '', /starts a fresh session/);
  assert.doesNotMatch(freshEl?.className ?? '', /border-accent/);

  // Toggling back to continue restores the guardrail; widening interval to 6h + 1ms clears it to neutral copy.
  await click(host.querySelector('[role="switch"][aria-labelledby="routine-fresh-label"]'));
  assert.match(host.querySelector('#routine-fresh-note')?.textContent ?? '', /Frequent runs can use more tokens/);
  await act(async () => {
    useApp.setState({ tasks: [{ ...useApp.getState().tasks[0], schedule: { type: 'interval', everyMs: SIX_H + 1 } }] });
  });
  assert.equal(host.querySelector('#routine-fresh-note')?.textContent, 'Each run continues the conversation, re-reading the earlier runs.');

  // Non-interval schedules (fixed_time, once, webhook) never trigger the guardrail.
  for (const schedule of [
    { type: 'fixed_time', timeOfDay: '09:00', weekdays: [0, 1, 2, 3, 4, 5, 6] },
    { type: 'once', runAt: '2026-12-30T09:00:00Z' },
    { type: 'webhook', signature: null },
  ]) {
    await act(async () => {
      useApp.setState({ tasks: [{ ...activeChatAtBoundary, schedule }] });
    });
    assert.doesNotMatch(host.querySelector('#routine-fresh-note')?.textContent ?? '', /Frequent runs can use more tokens/);
  }
});
