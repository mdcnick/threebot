import assert from 'node:assert/strict';
import { test, after, beforeEach, afterEach } from 'node:test';
import { MessageChannel } from 'node:worker_threads';
import { Window } from 'happy-dom';
import { buildOnce, domWindow, entryChunk } from './support.mts';
import { mkdtemp, writeFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { fileURLToPath } from "node:url";
const channels = [];
globalThis.MessageChannel = class extends MessageChannel { constructor() { super(); channels.push(this); } };
const window = domWindow(new Window({ url: 'http://inbox.test', width: 412, height: 915, settings: { device: { prefersReducedMotion: 'reduce' } } }));
for (const key of ['window','document','navigator','HTMLElement','Element','Node','Event','MouseEvent','PointerEvent','localStorage','location','requestAnimationFrame','cancelAnimationFrame','MutationObserver','IntersectionObserver','ResizeObserver','getComputedStyle']) Object.defineProperty(globalThis, key, { configurable: true, value: typeof window[key] === 'function' && key === 'getComputedStyle' ? window[key].bind(window) : window[key] });
globalThis.IS_REACT_ACT_ENVIRONMENT = true;
window.HTMLElement.prototype.getClientRects = () => [{ width: 32, height: 32 }] as unknown as DOMRectList;
const src = fileURLToPath(new URL('../src/', import.meta.url));
const bundle = await buildOnce({ configFile:false, logLevel:'silent', define:{'process.env.NODE_ENV':'"development"'}, plugins:[{name:'inbox', resolveId:id=>id.endsWith('virtual:inbox')?'\0inbox':undefined,load:id=>id==='\0inbox'?`export { createElement, act } from 'react'; export { createRoot } from 'react-dom/client'; export { Sidebar } from ${JSON.stringify(src+'components/Sidebar.tsx')}; export { SearchDialog } from ${JSON.stringify(src+'components/SearchDialog.tsx')}; export * from ${JSON.stringify(src+'store.ts')}; export { t3 } from ${JSON.stringify(src+'lib/t3.ts')}; export { api } from ${JSON.stringify(src+'lib/api.ts')};`:undefined}],ssr:{noExternal:true},build:{ssr:'virtual:inbox',write:false, rollupOptions: { output: { codeSplitting: false } } }});
const entry=entryChunk(bundle);
const directory=await mkdtemp(path.join(tmpdir(),'bot-inbox-test-')); await writeFile(path.join(directory,'entry.mjs'),entry.code);
const {createElement:h,act,createRoot,Sidebar,SearchDialog,useApp,t3,api,setThreadDone,snoozeThread,archiveThread,botStatus,resolvedSnoozes,completionNotification,loadThreadMeta,navigateSearchHit,loadArchivedThreads}=await import(pathToFileURL(path.join(directory, 'entry.mjs')).href);
const bot={slug:'sample',name:'Sample',projectId:'project',mainThreadId:'main',shape:'blob',color:'blue',createdAt:'2026-01-01',workspaceRoot:'/fixture',notifications:true};
const original={id:'main',projectId:'project',title:'Conversation',status:'completed',activityRunStatus:null,pendingRuntimeRequest:null,settledOverride:null,settledAt:null,archivedAt:null,snoozedUntil:null,lastVisitedAt:'2026-01-01',latestRunCompletedAt:'2026-01-01',latestRunStartedAt:'2026-01-01',latestRunId:'run',lineage:{parentThreadId:null,rootThreadId:'main'},updatedAt:'2026-01-01'};
let root,host,thread,commands;
beforeEach(()=>{
 thread={...original};commands=[];
 useApp.setState({searchSession:{query:"",filter:"All",index:0,scrollTop:0},bots:{sample:bot},threads:{main:thread},historicalBots:{},archivedThreads:{},previews:{},selected:null,settings:{sections:[]},sidebarCompact:false,snoozePresets:[{kind:'after',minutes:60}],toast:null,tasks:[],quietRuns:{}});
 t3.dispatch=async command=>{commands.push(command);if(command.type==='thread.settle'){thread={...thread,settledOverride:'settled',settledAt:'2026-01-02'};}if(command.type==='thread.unsettle')thread={...thread,settledOverride:'active',settledAt:null};if(command.type==='thread.snooze')thread={...thread,snoozedUntil:command.snoozedUntil};if(command.type==='thread.unsnooze')thread={...thread,snoozedUntil:null};if(command.type==='thread.archive')thread={...thread,archivedAt:'2026-01-02'};if(command.type==='thread.unarchive')thread={...thread,archivedAt:null};return{sequence:1};};
 t3.call=async tag=>tag==='orchestration.getThreadProjection'?{thread}:tag==='orchestration.getArchivedShellSnapshot'?{projects:[],threads:thread.archivedAt?[thread]:[]}:tag==='orchestration.searchThreads'?{matches:[]}:{entries:[],truncated:false};
 globalThis.fetch=async()=>Response.json({configured:false});
 host=document.createElement('main');document.body.append(host);root=createRoot(host);
});
afterEach(async()=>{await act(async()=>root.unmount());host.remove();});
after(async()=>{for(const c of channels){c.port1.close();c.port2.close();}await window.happyDOM.close();await rm(directory,{recursive:true,force:true});});
const click=async(label)=>{const element=[...document.querySelectorAll<HTMLElement>('[role=menuitem]'),...document.querySelectorAll('button')].find(e=>e.textContent.trim()===label||e.getAttribute('aria-label')===label);assert.ok(element,`missing ${label}`);await act(async()=>element.click());};

test('Mark as finished and Reopen use the confirmed lifecycle; archived Bots stay reachable',async()=>{
 await act(async()=>root.render(h(Sidebar,{wide:true})));
 await click('Options for Sample');await click('Mark as finished');
 assert.equal(commands[0].type,'thread.settle');assert.equal(botStatus(bot),'done');
 await click('Options for Sample');await click('Reopen');assert.equal(commands[1].reason,'user');assert.equal(botStatus(bot),'idle');
 await click('Options for Sample');await click('Archive');
 assert.equal(useApp.getState().bots.sample.hidden,undefined);assert.ok(document.querySelector('[aria-label="Chat with Sample"]'));
 assert.equal(useApp.getState().threads.main.archivedAt,'2026-01-02');
 await click('Options for Sample');await click('Unarchive conversation');assert.equal(useApp.getState().threads.main.archivedAt,null);
});

test('touch long press opens lifecycle menu and does not select the Bot',async()=>{
 await act(async()=>root.render(h(Sidebar,{wide:true})));
 const row=document.querySelector<HTMLElement>('[aria-label="Chat with Sample"]');
 await act(async()=>{row.dispatchEvent(new window.PointerEvent('pointerdown',{bubbles:true,pointerType:'touch',button:0,clientX:40,clientY:100}));await new Promise(r=>setTimeout(r,550));row.dispatchEvent(new window.PointerEvent('pointerup',{bubbles:true,pointerType:'touch'}));row.click();});
 assert.ok(document.body.textContent.includes('Archive'));assert.equal(useApp.getState().selected,null);assert.deepEqual(commands,[]);
});

test('failed lifecycle writes do not optimistically mark work done; snooze data survives a fresh store read without changing roster status',async()=>{
 const dispatch=t3.dispatch;t3.dispatch=async()=>{throw new Error('Permission denied')};
 await assert.rejects(setThreadDone('main',true),/Permission denied/);assert.equal(botStatus(bot),'idle');t3.dispatch=dispatch;
 const until=new Date(Date.now()+3600000).toISOString();await snoozeThread('main',until);assert.equal(botStatus(bot),'idle');
 useApp.setState({threads:{main:JSON.parse(JSON.stringify(thread))}});assert.equal(botStatus(bot),'idle');
 await snoozeThread('main',null);assert.equal(botStatus(bot),'idle');
 await assert.rejects(snoozeThread('main','2020-01-01T00:00:00Z'),/future/);
});

test('snooze presets skip elapsed choices and preserve next weekday semantics',()=>{
 const now=new Date(2026,9,26,19,0);
 const choices=resolvedSnoozes([{kind:'at',day:'today',time:'18:00'},{kind:'at',day:'tomorrow',time:'09:00'},{kind:'at',day:'monday',time:'09:00'}],now);
 assert.equal(choices.length,2);assert.equal(new Date(choices[0].snoozedUntil).getDate(),27);assert.equal(new Date(choices[1].snoozedUntil).getDate(),2);
});

test('completion notifications never repeat a user prompt or stale prior-run reply',async()=>{
 const notifications=[];globalThis.Notification=class {static permission='granted';constructor(title,options){notifications.push(options.body)}close(){}} as unknown as typeof Notification;
 api.threadPreviews=async()=>({main:{role:'user',text:'Private prompt',at:'2026-01-02'}});
 await completionNotification(thread);assert.deepEqual(notifications,['Finished']);
 api.threadPreviews=async()=>({main:{role:'assistant',text:'Older answer',at:'2025-12-01'}});
 await completionNotification(thread);assert.equal(notifications.at(-1),'Finished');
 api.threadPreviews=async()=>({main:{role:'assistant',text:'Current answer',at:'2026-01-02'}});
 await completionNotification(thread);assert.equal(notifications.at(-1),'Current answer');
});

test('a device with a push subscription leaves its notices to the service worker instead of stacking them',async()=>{
 const notifications=[];const previousNotification=globalThis.Notification;
 const prior=Object.getOwnPropertyDescriptor(globalThis.navigator,'serviceWorker');
 globalThis.Notification=class {static permission='granted';constructor(title,options){notifications.push({title,...options})}close(){}} as unknown as typeof Notification;
 Object.defineProperty(globalThis.navigator,'serviceWorker',{configurable:true,value:{async getRegistration(){return{pushManager:{async getSubscription(){return{endpoint:'https://web.push.apple.com/device'}}}};}}});
 try{
  await completionNotification(thread);
  assert.deepEqual(notifications,[],'the gateway push is the only notice on a subscribed device');
 }finally{
  if(prior)Object.defineProperty(globalThis.navigator,'serviceWorker',prior);else delete (globalThis.navigator as unknown as Record<string,unknown>).serviceWorker;
  globalThis.Notification=previousNotification;
 }
});

test('a new-thread routine names itself from its own projection, not the Bot chat previews',async()=>{
 const notifications=[];const previousNotification=globalThis.Notification;const previousPreviews=api.threadPreviews;
 globalThis.Notification=class {static permission='granted';constructor(title,options){notifications.push({title,...options})}close(){}} as unknown as typeof Notification;
 const task={id:'task-new',title:'Nightly',enabled:true,projectId:'project',threadId:null,threadMode:'new_thread',schedule:{type:'interval',everyMs:60000},runCount:1,lastRunAt:'2026-01-02T00:00:00Z',lastRunStatus:'succeeded'};
 const fresh={...thread,id:'new-thread',status:'completed',activityRunStatus:'completed',latestRunId:'run-2',latestRunStartedAt:'2026-01-02T00:00:10Z',latestRunCompletedAt:'2026-01-02T00:00:30Z',updatedAt:'2026-01-02T00:00:30Z'};
 useApp.setState({tasks:[task],routineAlerts:{'task-new':{alerts:{finished:true}}},threads:{main:thread,'new-thread':fresh},previews:{}});
 let stamps={};let newThreadReads=0;
 api.threadPreviews=async (value)=>{stamps=value as Record<string,string>;if(!('new-thread' in (value as Record<string,string>)))return {};newThreadReads+=1;return {'new-thread':{role:'assistant',text:'Fresh report',at:'2026-01-02T00:00:20Z',routine:{taskId:'task-new',runId:'run-2'}}};};
 try{
  await Promise.all([completionNotification(fresh),completionNotification(fresh)]);
  assert.ok(notifications.length>=1,'the routine notice is missing when only the chat was read');
  assert.equal(notifications[0].title,'Sample · Nightly');
  assert.equal(notifications[0].tag,'routine:task-new');
  assert.ok('new-thread' in stamps,'the focused projection for the affected thread was not requested');
  assert.equal(newThreadReads,1,'concurrent notifications share one focused preview read');
 }finally{globalThis.Notification=previousNotification;api.threadPreviews=previousPreviews;}
});

test('a shell without updatedAt still reads the affected projection through its run timestamp',async()=>{
 const notifications=[];const previousNotification=globalThis.Notification;const previousPreviews=api.threadPreviews;
 globalThis.Notification=class {static permission='granted';constructor(title,options){notifications.push({title,...options})}close(){}} as unknown as typeof Notification;
 const task={id:'task-new',title:'Nightly',enabled:true,projectId:'project',threadId:null,threadMode:'new_thread',schedule:{type:'interval',everyMs:60000},runCount:1,lastRunAt:'2026-01-02T00:00:00Z',lastRunStatus:'succeeded'};
 const fresh={...thread,id:'new-thread',status:'completed',activityRunStatus:'completed',latestRunId:'run-2',latestRunStartedAt:'2026-01-02T00:00:10Z',latestRunCompletedAt:'2026-01-02T00:00:30Z',updatedAt:''};
 useApp.setState({tasks:[task],routineAlerts:{'task-new':{alerts:{finished:true}}},threads:{main:thread,'new-thread':fresh},previews:{}});
 let stamps={};
 api.threadPreviews=async (value)=>{stamps=value as Record<string,string>;return {'new-thread':{role:'assistant',text:'Fresh report',at:'2026-01-02T00:00:20Z',routine:{taskId:'task-new',runId:'run-2'}}};};
 try{
  await completionNotification(fresh);
  assert.equal(notifications.length,1,'a missing updatedAt must not mute the routine notice');
  assert.equal(stamps['new-thread'],'2026-01-02T00:00:30Z','the completed run timestamp is the safe fallback stamp');
 }finally{globalThis.Notification=previousNotification;api.threadPreviews=previousPreviews;}
});

test('a manual turn in a routine thread does not notify as the routine',async()=>{
 const notifications=[];const previousNotification=globalThis.Notification;const previousPreviews=api.threadPreviews;
 globalThis.Notification=class {static permission='granted';constructor(title,options){notifications.push({title,...options})}close(){}} as unknown as typeof Notification;
 const task={id:'task-own',title:'Nightly',enabled:true,projectId:'project',threadId:'own-thread',threadMode:'continue',schedule:{type:'interval',everyMs:60000},runCount:2,lastRunAt:'2026-01-02T00:00:00Z',lastRunStatus:'succeeded'};
 const ownThread={...thread,id:'own-thread',status:'completed',activityRunStatus:'completed',latestRunId:'manual-run',latestRunStartedAt:'2026-01-02T01:00:10Z',latestRunCompletedAt:'2026-01-02T01:00:30Z',updatedAt:'2026-01-02T01:00:30Z'};
 useApp.setState({tasks:[task],routineAlerts:{'task-own':{alerts:{finished:true}}},threads:{main:thread,'own-thread':ownThread},previews:{}});
 api.threadPreviews=async (value)=>{const stamps=value as Record<string,string>;if(!('own-thread' in stamps))return {};return {'own-thread':{role:'assistant',text:'Manual reply',at:'2026-01-02T01:00:20Z'}};};
 try{
  await completionNotification(ownThread);
  assert.deepEqual(notifications,[],'manual text must not be announced under the routine identity');
 }finally{globalThis.Notification=previousNotification;api.threadPreviews=previousPreviews;}
});

test('old gateways also hide short voice calls without changing the data source',async()=>{
 const meta={reactions:{},voiceCalls:[{at:'failed',seconds:9},{at:'recorded',seconds:10}]};api.threadMeta=async()=>meta;
 await loadThreadMeta('main');assert.deepEqual(useApp.getState().threadMeta.main.voiceCalls,[meta.voiceCalls[1]]);assert.equal(meta.voiceCalls.length,2);
});

test('global file search reads the backend index and opens the exact signed result',async()=>{
 let searches=0;
 t3.call=async(tag,payload)=>{
  if(tag==='projects.searchEntries'){searches++;assert.equal(payload.cwd,'/fixture');return{entries:[{path:'reports/sample.txt',kind:'file'}],truncated:false};}
  if(tag==='orchestration.searchThreads')return{matches:[]};
  if(tag==='assets.createUrl'){assert.equal(payload.resource.threadId,'main');assert.equal(payload.resource.path,'reports/sample.txt');return{relativeUrl:'/signed/sample'};}
  throw new Error('Unexpected search request');
 };
 globalThis.fetch=async url=>url==='/t3/signed/sample'?new Response('Exact sample file contents'):Response.json({configured:false});
 await act(async()=>root.render(h(SearchDialog)));
 const input=document.querySelector('input');
 await act(async()=>{Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype,'value').set.call(input,'sample');input.dispatchEvent(new window.Event('input',{bubbles:true}));});
 await click('Files');await act(async()=>new Promise(r=>setTimeout(r,250)));
 assert.equal(searches,1);const result=document.querySelector<HTMLElement>('[role="option"]');assert.ok(result.textContent.includes('reports/sample.txt'));
 await act(async()=>result.click());assert.ok(document.body.textContent.includes('Exact sample file contents'));
});

test('global message navigation preserves the hit id and reveals its older entry',async()=>{
 t3.call=async tag=>tag==='orchestration.getThreadFamily'?{threads:[]}:{turnItems:[{id:'first',messageId:'other'},{id:'exact-entry',messageId:'hit-message'}]};
 const messages=document.createElement('div');messages.className='chat-messages';host.append(messages);
 const earlier=document.createElement('button');earlier.textContent='Load earlier messages';messages.append(earlier);
 let scrolled=false,animated=false;
 earlier.onclick=()=>{const entry=document.createElement('div');entry.dataset.chatEntry='exact-entry';const content=document.createElement('p');content.textContent='Matching message';content.className="bubble";content.animate=()=>{animated=true;return{} as Animation};content.scrollIntoView=()=>{scrolled=true;};entry.append(content);entry.animate=()=>({} as Animation);earlier.replaceWith(entry);};
 await navigateSearchHit(bot,{threadId:'main',messageId:'hit-message',query:'matching'});
 await new Promise(resolve=>setImmediate(resolve));
 assert.equal(scrolled,true);assert.equal(animated,true);assert.equal(useApp.getState().selected,'sample');assert.equal(useApp.getState().selectedThreadId,null);
 assert.equal(commands[0].type,'thread.visit');
});

test('refreshing local archives preserves environment-scoped archived conversations',async()=>{
 const key='environment:remote:same-id';const archived={...original,id:key,archivedAt:'2026-01-02',environmentId:'remote'};
 useApp.setState({threads:{main:thread,[key]:archived},archivedThreads:{[key]:archived}});
 t3.call=async()=>({threads:[],projects:[]});await loadArchivedThreads();
 assert.equal(useApp.getState().threads[key].id,key);assert.equal(useApp.getState().archivedThreads[key].id,key);
});

for (const wide of [false, true]) test(`archived and snoozed main Bots stay in the normal ${wide ? 'mobile' : 'desktop'} roster`, async () => {
 const until = new Date(Date.now() + 3600000).toISOString();
 useApp.setState({threads:{main:{...original,archivedAt:'2026-01-02',snoozedUntil:until}}});
 await act(async()=>root.render(h(Sidebar,{wide})));
 assert.ok(host.querySelector('[aria-label="Chat with Sample"]'));
 assert.doesNotMatch(host.textContent,/Snoozed|Load older done conversations/);
 assert.equal(host.querySelectorAll('[aria-label="Conversation filters"]').length,0);
 await click('Options for Sample');
 assert.doesNotMatch(document.body.textContent,/Snooze|auto-settle|Choose date/);
 assert.equal(useApp.getState().threads.main.snoozedUntil,until);
 assert.deepEqual(commands,[]);
});

test('a Bot row shows dots while it works, and Move to opens beside its menu on hover',async()=>{
 useApp.setState({settings:{sections:['Work','Home']},threads:{main:{...original,status:'running',activityRunStatus:'running'}}});
 await act(async()=>root.render(h(Sidebar,{wide:false})));
 assert.ok(host.querySelector('.working-dots'));
 await click('Options for Sample');
 const item=(name)=>[...document.querySelectorAll('.app-menu-item')].find(el=>el.textContent===name);
 const hover=(name)=>act(async()=>{item(name).dispatchEvent(Object.assign(new Event('pointerover',{bubbles:true}),{pointerType:'mouse'}));await new Promise(r=>setTimeout(r,150));});
 assert.equal(item('Work'),undefined);
 await hover('Move to');
 assert.ok(item('Rename Bot')); assert.ok(item('Work')); assert.ok(item('New section…'));
 await act(async()=>item('Work').dispatchEvent(new Event('pointerdown',{bubbles:true})));
 assert.ok(item('Work'),'pressing a submenu item keeps the menu open for its click');
 await hover('Rename Bot');
 assert.equal(item('Work'),undefined);
 await hover('Move to');
 await act(async()=>item('Move to').dispatchEvent(new MouseEvent('click',{bubbles:true})));
 assert.equal(document.querySelectorAll('.app-menu').length,1,'opening Move to in place closes the flyout');
 assert.ok(item('Work'));
});

test('dragging a Bot moves it to a section, out of it and to the pinned Bots',async()=>{
 const saved:unknown[]=[];
 const original={saveBot:api.saveBot,bots:api.bots};
 const moved={...bot,slug:'moved',name:'Moved',primary:false,pinned:false,section:'Work',mainThreadId:'moved-main'};
 const server={main:{...bot,slug:'main',name:'Main',primary:true},moved};
 api.saveBot=async(slug,patch)=>{saved.push([slug,patch]);server[slug]={...server[slug],...patch};return server[slug];};
 api.bots=async()=>Object.values(server);
 try{
  useApp.setState({bots:{...server},settings:{...useApp.getState().settings,sections:['Work','Besties']}});
  await act(async()=>root.render(h(Sidebar)));
  let dropEffect='';
  const fire=(target,type,types=['application/x-threebot-bot'])=>act(async()=>{const dataTransfer={types,dropEffect:'',setData(){},setDragImage(){}};const event=Object.assign(new window.Event(type,{bubbles:true,cancelable:true}),{dataTransfer});target.dispatchEvent(event);dropEffect=dataTransfer.dropEffect;});
  const row=()=>{const rows=host.querySelectorAll('[draggable]');assert.equal(rows.length,1,'only the moved Bot can be dragged');return rows[0];};
  const section=(name)=>host.querySelector(`[aria-label^="${name}, "]`)?.parentElement;
  const place=()=>row().closest('.pinned-bots')?'pinned':row().parentElement.querySelector('[aria-label*=", "]')?.getAttribute('aria-label').split(',')[0];
  const drag=async(target)=>{await fire(row(),'dragstart');await fire(target(),'dragover');await fire(target(),'drop');await act(async()=>{await new Promise((resolve)=>setTimeout(resolve,0));});};
  assert.equal(host.querySelector('[aria-label="Main, main bot"]').closest('[draggable]'),null,'the Main Bot stays where it is');
  assert.equal(section('Unassigned'),undefined);
  assert.equal(place(),'Work');
  await fire(row(),'dragstart');await fire(section('Besties'),'dragover',['Files']);
  assert.equal(dropEffect,'none','a dragged file is not a Bot');
  assert.equal(section('Besties').classList.contains('bg-hover'),false,'a dragged file does not highlight a section');
  await fire(section('Besties'),'drop',['Files']);
  assert.equal(place(),'Work','dropping a file on a section does not move the Bot');
  assert.deepEqual(saved,[]);
  await fire(row(),'dragend');
  const steps=[['Work','Work'],['Besties','Besties'],['Unassigned','Unassigned'],['pinned','pinned'],['pinned','pinned'],['Unassigned','Unassigned']];
  for(const [target,expected] of steps){await drag(()=>target==='pinned'?host.querySelector('.pinned-bots'):section(target));assert.equal(place(),expected,`dropped on ${target}`);}
  assert.deepEqual(saved,[['moved',{section:'Besties',pinned:false}],['moved',{section:null,pinned:false}],['moved',{pinned:true}],['moved',{section:null,pinned:false}]],'dropping a Bot where it already is saves nothing');
 }finally{Object.assign(api,original);}
});

test('existing search reaches historical Bot identities after removing the Archived view',async()=>{
 const historical={...bot,slug:'retired',name:'Retired fixture Bot',mainThreadId:'old-main'};
 useApp.setState({historicalBots:{'archived:old-main':historical}});
 await act(async()=>root.render(h(SearchDialog)));
 await click('Bots');
 const result=[...document.querySelectorAll<HTMLElement>('[role="option"]')].find(el=>el.textContent.includes('Retired fixture Bot'));
 assert.ok(result);
 await act(async()=>result.click());
 assert.equal(useApp.getState().selected,'archived:old-main');
 assert.equal(useApp.getState().historicalBots['archived:old-main'].mainThreadId,'old-main');
});

test('Search remount restores query, filter and result position, with the query selected',async()=>{
 useApp.setState({searchSession:{query:'Sample',filter:'Bots',index:0,scrollTop:120}});
 await act(async()=>root.render(h(SearchDialog)));
 const input=document.querySelector<HTMLInputElement>('.search-dialog input');
 assert.equal(input.value,'Sample');
 assert.equal(document.activeElement,input);
 assert.deepEqual([input.selectionStart,input.selectionEnd],[0,6],'restored query is selected so typing replaces it');
 assert.equal(document.querySelector('.search-filters [aria-pressed=true]').textContent,'Bots');
 assert.equal(document.querySelector('.search-results').scrollTop,120);
 const result=document.querySelector<HTMLElement>('[role=option]');
 await act(async()=>result.click());
 assert.equal(useApp.getState().dialog,null);
 assert.equal(useApp.getState().selected,'sample');
 assert.deepEqual(useApp.getState().searchSession,{query:'Sample',filter:'Bots',index:0,scrollTop:120});
});


test('pinned mobile menu starts with read state and retains lifecycle actions in More', async () => {
 const primary={...bot,primary:true};
 thread={...thread,lastVisitedAt:'2025-01-01',latestRunCompletedAt:'2026-01-01'};
 useApp.setState({bots:{sample:primary},threads:{main:thread}});
 const dispatch=t3.dispatch;
 t3.dispatch=async command=>{if(command.type==='thread.visit')thread={...thread,lastVisitedAt:command.visitedAt};return dispatch(command);};
 await act(async()=>root.render(h(Sidebar,{wide:true})));
 const target=document.querySelector('.pinned-bot');
 await act(async()=>target.dispatchEvent(new window.MouseEvent('contextmenu',{bubbles:true,clientX:20,clientY:100})));
 const labels=()=>[...document.querySelectorAll('[role=menuitem]')].map(e=>e.textContent.trim());
 assert.deepEqual(labels(),['Mark Read','Replace Primary Bot…','Hide','More']);
 await click('Mark Read');
 assert.equal(commands.at(-1).type,'thread.visit');
 assert.equal(useApp.getState().selected,null,'Mark as Read does not open the conversation');
 assert.equal(botStatus(primary),'idle');
 await act(async()=>target.dispatchEvent(new window.MouseEvent('contextmenu',{bubbles:true,clientX:20,clientY:100})));
 assert.equal(labels()[0],'Mark as Unread');
 await click('More');
 assert.ok(labels().includes('Mark as finished')); assert.ok(labels().includes('Archive')); assert.ok(labels().includes('Rename Bot'));
});

test('a Bot whose T3 project is archived in T3 Code moves to Hidden Bots, and Unhide unarchives it',async()=>{
 const calls=[];t3.call=async(tag,payload)=>{calls.push({tag,payload});return {sequence:1};};
 useApp.setState({projects:{project:{id:'project',title:'Sample',workspaceRoot:'/fixture',defaultModelSelection:null,archivedAt:'2026-11-01T00:00:00Z',createdAt:'2026-01-01',updatedAt:'2026-01-01'}}});
 await act(async()=>root.render(h(Sidebar,{wide:true})));
 assert.match(host.textContent,/Hidden Bots 1/);
 await click('Hidden Bots 1');assert.ok(document.querySelector('[aria-label="Chat with Sample"]'));
 await click('Options for Sample');await click('Unhide');
 const mutate=calls.find(c=>c.tag==='projects.mutate');assert.ok(mutate);assert.equal(mutate.payload.type,'project.update');assert.equal(mutate.payload.projectId,'project');assert.equal(mutate.payload.archived,false);
 assert.equal(useApp.getState().projects.project.archivedAt,null);assert.doesNotMatch(host.textContent,/Hidden Bots/);
 useApp.setState({projects:{}});
});

test('a routine ending in (pass) raises no in-app notification',async()=>{
 const notifications=[];const previousNotification=globalThis.Notification;const previousPreviews=api.threadPreviews;
 globalThis.Notification=class {static permission='granted';constructor(title,options){notifications.push({title,...options})}close(){}} as unknown as typeof Notification;
 const task={id:'task-pass',title:'Nightly',enabled:true,projectId:'project',threadId:'main',threadMode:'fresh_session',schedule:{type:'interval',everyMs:60000},runCount:1,lastRunAt:'2026-01-02T00:00:00Z',lastRunStatus:'succeeded'};
 const completed={...thread,status:'completed',activityRunStatus:'completed',pendingRuntimeRequest:null,latestRunCompletedAt:'2026-01-02T00:00:30Z',updatedAt:'2026-01-02T00:00:30Z'};
 useApp.setState({tasks:[task],routineAlerts:{'task-pass':{alerts:{finished:true}}},previews:{}});
 api.threadPreviews=async()=>({main:{role:'assistant',text:"Product newsletter, doesn't qualify. (pass)",at:'2026-01-02T00:00:30Z',pass:true,routine:{taskId:'task-pass',runId:'run'}}});
 try{
  await completionNotification(completed);
  assert.deepEqual(notifications,[],'a quiet pass must not raise a notice');
  assert.equal(useApp.getState().quietRuns.main,'run','the run is recorded as quiet for the unread dot');
 }finally{globalThis.Notification=previousNotification;api.threadPreviews=previousPreviews;}
});

test('a routine status line ending in the word still raises a notice',async()=>{
 const notifications=[];const previousNotification=globalThis.Notification;const previousPreviews=api.threadPreviews;
 globalThis.Notification=class {static permission='granted';constructor(title,options){notifications.push({title,...options})}close(){}} as unknown as typeof Notification;
 const task={id:'task-status',title:'Nightly',enabled:true,projectId:'project',threadId:'main',threadMode:'fresh_session',schedule:{type:'interval',everyMs:60000},runCount:1,lastRunAt:'2026-01-02T00:00:00Z',lastRunStatus:'succeeded'};
 const completed={...thread,status:'completed',activityRunStatus:'completed',pendingRuntimeRequest:null,latestRunCompletedAt:'2026-01-02T00:00:30Z',updatedAt:'2026-01-02T00:00:30Z'};
 useApp.setState({tasks:[task],routineAlerts:{'task-status':{alerts:{finished:true}}},previews:{}});
 api.threadPreviews=async()=>({main:{role:'assistant',text:'Nightly checks:\n- lint (pass)',at:'2026-01-02T00:00:30Z',routine:{taskId:'task-status',runId:'run'}}});
 try{
  await completionNotification(completed);
  assert.equal(notifications.length,1);
  assert.equal(notifications[0].title,'Sample · Nightly');
  assert.equal(notifications[0].body,'Nightly checks:\n- lint (pass)');
  assert.equal(useApp.getState().quietRuns.main,undefined,'a report run is not recorded as quiet');
 }finally{globalThis.Notification=previousNotification;api.threadPreviews=previousPreviews;}
});

test('a quiet (pass) routine run does not mark the Bot unread',()=>{
 const task={id:'task-pass',title:'Nightly',enabled:true,projectId:'project',threadId:'main',threadMode:'fresh_session',schedule:{type:'interval',everyMs:60000},runCount:1,lastRunAt:'2026-01-02T00:00:00Z',lastRunStatus:'succeeded'};
 const quiet={...thread,status:'completed',activityRunStatus:'completed',latestRunId:'run-pass',latestRunStartedAt:'2026-01-02T00:00:10Z',latestRunCompletedAt:'2026-01-02T00:00:30Z',latestVisibleMessage:{id:'pass',role:'assistant',text:'Nothing new in the inbox. (pass)',updatedAt:'2026-01-02T00:00:30Z'},updatedAt:'2026-01-02T00:00:30Z'};
 const passPreview={role:'assistant',kind:'text',text:'Nothing new in the inbox. (pass)',at:'2026-01-02T00:00:30Z',pass:true,routine:{taskId:'task-pass',runId:'run-pass'}};
 // After a reload, the gateway's preview says the routine's run was a quiet pass.
 useApp.setState({tasks:[task],threads:{main:quiet},selected:null,previews:{main:passPreview},quietRuns:{}});
 assert.equal(botStatus(bot),'idle');
 // A report (no pass mark) still marks the run unread.
 useApp.setState({previews:{main:{...passPreview,text:'- lint (pass)',pass:undefined}}});
 assert.equal(botStatus(bot),'unread');
 // Without a preview, the run the notifier recorded keeps it quiet.
 useApp.setState({previews:{},quietRuns:{main:'run-pass'}});
 assert.equal(botStatus(bot),'idle');
 // A failed run is never a quiet pass.
 useApp.setState({threads:{main:{...quiet,status:'failed'}}});
 assert.notEqual(botStatus(bot),'idle');
 // A manual (pass) with no routine run behind it is not a routine pass.
 useApp.setState({threads:{main:quiet},previews:{main:{...passPreview,routine:undefined}},quietRuns:{}});
 assert.equal(botStatus(bot),'unread');
});
