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
const window = domWindow(new Window({ url: 'http://routine-progress.test' }));
for (const key of ['window','document','navigator','HTMLElement','Element','Node','Event','MouseEvent','localStorage','requestAnimationFrame','cancelAnimationFrame','IntersectionObserver']) Object.defineProperty(globalThis,key,{configurable:true,value:window[key]});
globalThis.getComputedStyle = window.getComputedStyle.bind(window); globalThis.IS_REACT_ACT_ENVIRONMENT = true;
const src = fileURLToPath(new URL('../src/',import.meta.url));
const bundle = await buildOnce({ configFile:false,logLevel:'silent',define:{'process.env.NODE_ENV':'"development"'}, plugins:[{name:'routine-progress-tests',resolveId:id=>id.endsWith('virtual:routine-progress')?'\0routine-progress':undefined,load:id=>id==='\0routine-progress'?`export {createElement,act} from 'react'; export {createRoot} from 'react-dom/client'; export {RoutineDetail} from ${JSON.stringify(src+'components/Details.tsx')}; export {useApp} from ${JSON.stringify(src+'store.ts')}; export {t3} from ${JSON.stringify(src+'lib/t3.ts')};`:undefined}],ssr:{noExternal:true},build:{ssr:'virtual:routine-progress',write:false, rollupOptions: { output: { codeSplitting: false } } }});
const temp = await mkdtemp(join(tmpdir(),'bot-routine-progress-tests-')); const file=join(temp,'test.mjs'); await writeFile(file,entryChunk(bundle).code);
const {createElement:h,act,createRoot,RoutineDetail,useApp,t3} = await import(pathToFileURL(file).href);
after(async()=>{for(const c of channels){c.port1.close();c.port2.close();}await window.happyDOM.close();await rm(temp,{recursive:true,force:true});});
const model={instanceId:'provider',model:'example',options:[{id:'effort',value:'high'}]};
const bot={slug:'lab',name:'Lab',projectId:'project',mainThreadId:'thread',model,environmentId:'local'};
const original={id:'routine-1',title:'Check example',prompt:'Read example data',enabled:false,schedule:{type:'fixed_time',timeOfDay:'09:00',weekdays:[1,2,3,4,5]},projectId:'project',threadId:null,workspaceStrategy:{type:'worktree',baseRef:'main',branch:'example',startFromOrigin:true},modelSelection:model,runtimeMode:'auto',interactionMode:'plan',runCount:4,lastRunAt:'2026-10-30T08:00:00Z',lastRunStatus:'succeeded',lastRunError:null,nextRunAt:null};
const reply=(body,status=200)=>new Response(JSON.stringify(body),{status,headers:{'content-type':'application/json'}});
const note=(patch={})=>({available:true,status:'ok',routineId:'routine-1',progress:'Handled up to #40.\nNext: #41–#50.',updatedAt:'2026-10-30T08:05:00Z',bytes:120,maxBytes:8192,...patch});
let root,host,fetches,progressReply,clearReplies;
beforeEach(()=>{
 fetches=[];clearReplies=[];
 progressReply=async()=>reply({available:true,status:'ok',routineId:'routine-1',progress:null,updatedAt:null,bytes:0,maxBytes:8192});
 globalThis.fetch=async(input: RequestInfo | URL,init: RequestInit={})=>{
  const url=String(input);fetches.push({url,method:init.method??'GET',body:init.body});
  if(url==='/api/routine-history?task=routine-1')return reply({rows:[],observingSince:'2026-01-01T00:00:00Z',incomplete:false,observing:true});
  if(url==='/api/bots/lab/routines/routine-1/progress'){
   if(init.method==='DELETE'){const next=clearReplies.shift();return next?next():reply({available:true,cleared:true});}
   return progressReply();
  }
  return new Response('{}',{status:404});
 };
 t3.call=async()=>({});
 t3.dispatch=async()=>({sequence:1});
 useApp.setState({bots:{lab:bot},threads:{},machines:null,tasks:[structuredClone(original)],detailsTab:'details',routineAlerts:{},settings:{...useApp.getState().settings,timezone:'Europe/Madrid'}});
 host=document.createElement('main');document.body.append(host);root=createRoot(host);
});
afterEach(async()=>{await act(async()=>root.unmount());document.body.replaceChildren();});
const render=async(task: typeof original & { threadMode?: string } = original,b=bot)=>act(async()=>root.render(h(RoutineDetail,{bot:b,task,onBack(){},onEdit(){}})));
const button=(text)=>[...document.querySelectorAll('button')].find(el=>el.textContent.trim()===text);
const click=async(el)=>{assert.ok(el,`expected a ${el?.textContent} button`);await act(async()=>el.click());};
const progressFetches=()=>fetches.filter(f=>f.url.endsWith('/progress'));
const heading=()=>[...document.querySelectorAll('h3')].find(el=>el.textContent === 'Progress note');
const confirmGroup=()=>[...document.querySelectorAll('[role="group"]')].find(el=>el.getAttribute('aria-labelledby')&&el.querySelector('p[id]')?.textContent.startsWith('Clear this progress note?'));

test('a routine with no note and no fresh session keeps the section out of the details',async()=>{
 await render();
 assert.equal(progressFetches().length,1);
 assert.equal(Boolean(heading()),false);
 assert.ok(!host.textContent.includes('Progress note'));
});
test('a fresh-session routine with no note says the routine can save one',async()=>{
 const task={...original,threadId:'thread',threadMode:'fresh_session'};
 await render(task);
 assert.match(host.textContent,/Progress note/);
 assert.match(host.textContent,/Where this routine left off and what's next\./);
 assert.match(host.textContent,/No progress note yet\. The routine can save one between runs\./);
 assert.equal(button('Clear progress note'),undefined);
});
test('a loaded note shows its date, content and a long note expands without a nested scroller',async()=>{
 const long=['line 1','line 2','line 3','line 4','line 5','line 6','line 7','line 8','line 9','line 10'].join('\n');
 progressReply=async()=>reply(note({progress:long,bytes:7600}));
 await render();
 assert.match(host.textContent,/Progress note/);
 const text=host.textContent;
 assert.ok(text.indexOf('Where it runs')<text.indexOf('Progress note'),'the note follows Where it runs');
 assert.ok(text.indexOf('Progress note')<text.indexOf('Notifications'),'the note comes before Notifications');
 assert.match(host.textContent,/Updated /);
 assert.match(host.textContent,/2026/);
 assert.match(host.textContent,/7\.4 of 8 KB/);
 assert.match(host.textContent,/line 6/);
 assert.ok(!host.textContent.includes('line 7'),'the preview stops before the seventh line');
 assert.ok(!host.querySelector('.md-table-toolbar'),'a note never gains table sorting controls');
 const more=button('Show more');
 assert.equal(more.getAttribute('aria-expanded'),'false');
 await click(more);
 assert.match(host.textContent,/line 10/);
 assert.equal(button('Show less').getAttribute('aria-expanded'),'true');
 await click(button('Show less'));
 assert.ok(!host.textContent.includes('line 10'));
});
test('a note under the size warning threshold does not show kilobytes',async()=>{
 progressReply=async()=>reply(note({bytes:4000}));
 await render();
 assert.match(host.textContent,/Handled up to #40\./);
 assert.ok(!host.textContent.includes('of 8 KB'));
});
test('a table in a note stays a plain accessible table without sorting controls',async()=>{
 const table='Handled:\n\n| Item | State |\n| --- | --- |\n| one | done |\n| two | done |\n| three | done |\n| four | done |';
 progressReply=async()=>reply(note({progress:table,bytes:200}));
 await render();
 assert.equal(Boolean(host.querySelector('table')),true);
 assert.equal(Boolean(host.querySelector('.md-table-toolbar')),false,'no filter or sort controls in a read-only note');
 assert.equal(Boolean(host.querySelector('input[type="search"]')),false);
});
test('a note past the cap is a clearable state, not a load error',async()=>{
 progressReply=async()=>reply({available:true,status:'too_large',routineId:'routine-1',progress:null,updatedAt:'2026-10-30T08:05:00Z',bytes:9000,maxBytes:8192});
 clearReplies.push(()=>reply({available:true,cleared:true}));
 await render();
 assert.match(host.textContent,/This progress note is over the 8 KB limit and can't be read\. Ask the Bot to shorten or clear it\./);
 assert.match(host.textContent,/It is 8\.8 KB\./);
 assert.equal(document.querySelector('[role="alert"]'),null);
 await click(button('Clear progress note'));
 assert.ok(confirmGroup());
 await click(button('Clear note'));
 assert.equal(JSON.parse(fetches.filter(f=>f.method==='DELETE').at(-1).body).expectedUpdatedAt,'2026-10-30T08:05:00Z');
 assert.ok(!host.textContent.includes('limit and can\'t be read'));
});
test('a Bot on another machine never reads this disk, and says where the note is',async()=>{
 useApp.setState({bots:{lab:{...bot,environmentId:'other'}},machines:[{environmentId:'other',label:'Other',local:false,status:'online',lastSeenAt:null,t3Version:null,threebotVersion:null,laptop:false,route:'direct',paired:true,lastError:null}],tasks:[{...original,threadId:'thread',threadMode:'fresh_session'}]});
 await render({...original,threadId:'thread',threadMode:'fresh_session'},{...bot,environmentId:'other'});
 assert.equal(progressFetches().length,0);
 assert.match(host.textContent,/The progress note is on the Bot's machine and isn't available here\./);
 assert.equal(button('Clear progress note'),undefined);
 assert.equal(document.querySelector('[aria-label="Refresh progress note"]'),null);
});
test('an ambiguous routine is never queried and never shown',async()=>{
 const other={...bot,slug:'other'};
 useApp.setState({bots:{lab:bot,other}});
 const task={...original,threadId:'own-thread'};
 await render(task);
 assert.equal(progressFetches().length,0);
 assert.equal(Boolean(heading()),false);
 assert.ok(!host.textContent.includes('Progress note'));
});
test('a run in progress disables clearing and says why',async()=>{
 progressReply=async()=>reply(note());
 const task={...original,lastRunStatus:'running'};
 await render(task);
 const clear=button('Clear progress note');
 assert.ok(clear);
 assert.equal(clear.disabled,true);
 assert.match(host.textContent,/A run is in progress\. You can clear the note when it finishes\./);
});
test('succeeded with lastRunInProgress=true disables clearing, reloads when it finishes, and yields to lastRunQueued',async()=>{
 let current=note({progress:'Handled up to #40.'});
 progressReply=async()=>reply(current);
 const running={...original,lastRunStatus:'succeeded',lastRunInProgress:true};
 await render(running as typeof original);
 assert.equal(progressFetches().length,1);
 assert.equal(button('Clear progress note')?.disabled,true);
 assert.match(host.textContent,/A run is in progress\. You can clear the note when it finishes\./);

 // Queued takes precedence over lastRunInProgress: not treated as running.
 await render({ ...running, lastRunQueued: true } as typeof original);
 assert.equal(button('Clear progress note')?.disabled,false);
 assert.equal(progressFetches().length,2);

 // Back to running, then turn finishes (lastRunInProgress flips true -> false) with same lastRunAt/lastRunStatus:
 // progress note automatically reloads and clearing re-enables.
 await render(running as typeof original);
 assert.equal(progressFetches().length,3);
 current=note({progress:'Handled up to #60.',updatedAt:'2026-10-30T08:10:00Z'});
 await render({ ...running, lastRunInProgress: false } as typeof original);
 assert.equal(progressFetches().length,4);
 assert.equal(button('Clear progress note')?.disabled,false);
 assert.match(host.textContent,/Handled up to #60\./);
});
test('clearing asks first, opens on Cancel, restores focus on Cancel, then moves focus and announces',async()=>{
 progressReply=async()=>reply(note());
 await render();
 const clear=button('Clear progress note');
 await click(clear);
 const group=confirmGroup();
 assert.ok(group,'the inline confirmation is a labelled group');
 const labels=[...group.querySelectorAll('button')].map(el=>el.textContent.trim());
 assert.deepEqual(labels,['Cancel','Clear note'],'Cancel comes first and takes focus');
 assert.equal(document.activeElement?.textContent.trim(),'Cancel');
 await click(button('Cancel'));
 assert.equal(confirmGroup(),undefined);
 assert.equal(document.activeElement?.textContent.trim(),'Clear progress note');

 await click(button('Clear progress note'));
 clearReplies.push(()=>reply({available:true,cleared:true}));
 await click(button('Clear note'));
 const sent=JSON.parse(fetches.filter(f=>f.method==='DELETE').at(-1).body);
 assert.equal(sent.expectedUpdatedAt,'2026-10-30T08:05:00Z');
 assert.ok(!host.textContent.includes('Handled up to #40.'));
 assert.equal(document.activeElement?.tagName,'H3');
 assert.equal(document.activeElement?.textContent,'Progress note');
 await act(async()=>{await new Promise(resolve=>setTimeout(resolve,40));});
 assert.equal(document.querySelector('[aria-live="polite"]').textContent,'Progress note cleared.');
});
test('a failed clear keeps the confirmation open with an alert and a Retry',async()=>{
 progressReply=async()=>reply(note());
 await render();
 await click(button('Clear progress note'));
 clearReplies.push(()=>new Response('{}',{status:500}));
 await click(button('Clear note'));
 const group=confirmGroup();
 assert.ok(group,'the confirmation stays open');
 assert.equal(group.querySelector('[role="alert"]').textContent,"Couldn't clear the progress note.");
 assert.ok(button('Retry'));
 clearReplies.push(()=>reply({available:true,cleared:true}));
 await click(button('Retry'));
 assert.ok(!host.textContent.includes('Handled up to #40.'));
});
test('a conflict reloads the newer note, says so, and clears only the reviewed version',async()=>{
 let current=note({progress:'Handled up to #40.',updatedAt:'2026-10-30T08:05:00Z'});
 progressReply=async()=>reply(current);
 await render();
 await click(button('Clear progress note'));
 clearReplies.push(()=>reply({code:'conflict',updatedAt:'2026-10-30T09:00:00Z',message:'A newer progress note was saved. Reload and review it before clearing.'},409));
 current=note({progress:'Handled up to #80.',updatedAt:'2026-10-30T09:00:00Z'});
 await click(button('Clear note'));
 await act(async()=>{await new Promise(resolve=>setTimeout(resolve,10));});
 assert.match(confirmGroup().querySelector('[role="alert"]').textContent,/A newer progress note was saved\. Review it before clearing\./);
 assert.match(host.textContent,/Handled up to #80\./);
 clearReplies.push(()=>reply({available:true,cleared:true}));
 await click(button('Clear note'));
 assert.equal(JSON.parse(fetches.filter(f=>f.method==='DELETE').at(-1).body).expectedUpdatedAt,'2026-10-30T09:00:00Z');
 assert.ok(!host.textContent.includes('Handled up to #80.'));
});
test('a load failure shows an alert and Retry, and a failed refresh keeps the note it had',async()=>{
 progressReply=async()=>new Response('{}',{status:500});
 await render();
 assert.match(host.textContent,/[Cc]ouldn't load the progress note\./);
 assert.equal(document.querySelector('[role="alert"]').textContent,"Couldn't load the progress note.");
 progressReply=async()=>reply(note());
 await click(button('Retry'));
 assert.match(host.textContent,/Handled up to #40\./);

 progressReply=async()=>new Response('{}',{status:500});
 await render({...original,lastRunAt:'2026-10-30T10:00:00Z'});
 assert.match(host.textContent,/Handled up to #40\./,'the note loaded before the failed refresh stays');
 assert.match(host.textContent,/Couldn't refresh the progress note\. Showing the last loaded note\./);
 assert.ok(button('Retry'));
});
test('an in-flight refresh that finishes after clear cannot restore the deleted note',async()=>{
 progressReply=async()=>reply(note());
 await render();
 let resolveRefresh:((r:Response)=>void)|null=null;
 progressReply=()=>new Promise<Response>(resolve=>{resolveRefresh=resolve;});
 await click(document.querySelector('[aria-label="Refresh progress note"]'));
 await click(button('Clear progress note'));
 clearReplies.push(()=>reply({available:true,cleared:true}));
 await click(button('Clear note'));
 assert.ok(!host.textContent.includes('Handled up to #40.'));
 await act(async()=>{resolveRefresh?.(reply(note()));await new Promise(resolve=>setTimeout(resolve,10));});
 assert.ok(!host.textContent.includes('Handled up to #40.'),'stale refresh must not restore a cleared note');
 assert.equal(button('Clear progress note'),undefined);
});
