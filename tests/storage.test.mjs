import test from 'node:test';
import assert from 'node:assert/strict';
import vm from 'node:vm';
import fs from 'node:fs/promises';
import {documents,changes} from '../src/workspace-data.js';
import {deadlineParts,resolveDeadline} from '../src/deadline.js';
import {placeChecklist} from '../src/card-options.js';
import {compareOrderKey} from '../src/order-key.js';
async function setup(remote,fail=false){
 const writes=[],listeners=[],reads=[],oldView=structuredClone(remote);
 const context=vm.createContext({console,Set,Map,Date,JSON,Promise,Error});
 const deps={deadlineParts,resolveDeadline,firestore:{app:{}},getFirestore:()=>({}),documents,changes,compareOrderKey,collection:(_,path)=>path,doc:(_,path)=>path,
 getDoc:async path=>{reads.push(path);return {exists:()=>remote.has(path),data:()=>remote.get(path)}},
 getDocs:async path=>{reads.push(path);return {docs:[...remote].filter(([key])=>key.startsWith(path+'/')&&key.split('/').length===path.split('/').length+1).map(([key,value])=>({id:key.split('/').at(-1),data:()=>value}))}},
 onSnapshot:(path,next,error)=>{const listener={path,next,error,active:true};listeners.push(listener);return()=>{listener.active=false}},
 runTransaction:async(_,fn)=>{const pending=[];const result=await fn({get:async path=>({exists:()=>remote.has(path),data:()=>remote.get(path)}),update:(...v)=>pending.push(['update',...v]),set:(...v)=>pending.push(['set',...v]),delete:(...v)=>pending.push(['delete',...v])});if(fail)throw Error('offline');writes.push(...pending);return result;}};
 deps.getDocFromServer=deps.getDoc;deps.getDocsFromServer=async path=>({docs:[...oldView].filter(([key])=>key.startsWith(path+'/')&&key.split('/').length===path.split('/').length+1).map(([key,value])=>({id:key.split('/').at(-1),data:()=>value}))});
 const mod=new vm.SourceTextModule(await fs.readFile(new URL('../src/storage.js',import.meta.url),'utf8'),{context});
 await mod.link(async()=>new vm.SyntheticModule(Object.keys(deps),function(){for(const [k,v]of Object.entries(deps))this.setExport(k,v);},{context}));await mod.evaluate();
 return {api:mod.namespace,writes,listeners,reads};
}
const fixture=()=>({boards:[{id:'b',name:'Board',columns:[],cards:[{id:'c',title:'Card',assignees:[],checklist:[],comments:[],attachments:[]}]}]});
test('persists changed fields with author metadata',async()=>{
 const a=fixture(),b=fixture();b.boards[0].cards[0].title='New';const {api,writes}=await setup(documents(a));
 const committed=await api.persistWorkspace(a,b,'member-01');assert.equal(writes.length,1);assert.equal(writes[0][2].title,'New');assert.equal(writes[0][2].updatedBy,'member-01');assert.equal(writes[0][2].assigneeIds,undefined);
 assert.equal(committed[0].boardId,'b');assert.equal(committed[0].cardId,'c');assert.equal(committed[0].updatedAt,writes[0][2].updatedAt);
});
test('returned metadata supports a second edit without a false conflict',async()=>{
 const a=fixture(),b=fixture(),remote=documents(a);b.boards[0].cards[0].coverId='file';
 const first=await setup(remote);const [committed]=await first.api.persistWorkspace(a,b,'m');
 Object.assign(remote.get('workspaces/main/boards/b/cards/c'),first.writes[0][2]);
 Object.assign(b.boards[0].cards[0],{updatedBy:'m',updatedAt:committed.updatedAt});
 const c=structuredClone(b);c.boards[0].cards[0].title='Next edit';
 const second=await setup(remote);await second.api.persistWorkspace(b,c,'m');
 assert.equal(second.writes.length,1);
});
test('conflicting remote edit rejects without writes',async()=>{
 const a=fixture(),b=fixture(),remote=documents(a);b.boards[0].cards[0].title='New';remote.get('workspaces/main/boards/b/cards/c').title='Someone else';
 const {api,writes}=await setup(remote);await assert.rejects(api.persistWorkspace(a,b,'m'),/其他成員/);assert.equal(writes.length,0);
});
test('offline transaction rejects without reporting a successful write',async()=>{
 const a=fixture(),b=fixture();b.boards[0].cards[0].title='New';const {api,writes}=await setup(documents(a),true);
 await assert.rejects(api.persistWorkspace(a,b,'m'),/offline/);assert.equal(writes.length,0);
});
test('card removal is a soft archive',async()=>{
 const a=fixture(),b=fixture();b.boards[0].cards=[];const {api,writes}=await setup(documents(a));await api.persistWorkspace(a,b,'m');assert.equal(writes[0][0],'update');assert.equal(writes[0][2].archived,true);
});
test('attachment removal archives the file and updates the parent count',async()=>{
 const a=fixture(),b=fixture();a.boards[0].cards[0].attachments=[{id:'file',name:'Image'}];
 b.boards[0].cards[0].attachments=[{id:'file',name:'Image'}];b.boards[0].cards[0].attachments=[];
 const {api,writes}=await setup(documents(a));await api.persistWorkspace(a,b,'m');
 assert.equal(writes.length,2);
 assert.equal(writes.find(write=>write[1].endsWith('/attachments/file'))[2].archived,true);
 assert.equal(writes.find(write=>write[1].endsWith('/cards/c'))[2].attachmentCount,0);
});
test('child-only edit touches its parent card for realtime listeners',async()=>{
 const a=fixture(),b=fixture();a.boards[0].cards[0].checklist=[{id:'item',text:'Task',done:false}];
 b.boards[0].cards[0].checklist=[{id:'item',text:'Task',done:true}];
 const {api,writes}=await setup(documents(a));await api.persistWorkspace(a,b,'m');
 assert.equal(writes.length,2);
 assert.equal(writes.find(write=>write[1].endsWith('/cards/c'))[2].updatedBy,'m');
 assert.equal(writes.find(write=>write[1].endsWith('/checklist/item'))[2].done,true);
});
test('realtime subscription watches authorized boards and can be stopped',async()=>{
 const {api,listeners}=await setup(new Map());let changed=0;
 const stop=api.subscribeWorkspace({accessboard:['b','b']},()=>changed++,()=>{});
 assert.equal(listeners.length,3);
 for(const listener of listeners)listener.next({metadata:{hasPendingWrites:false}});
 assert.equal(changed,0);
 listeners[2].next({metadata:{hasPendingWrites:true}});
 assert.equal(changed,0);
 listeners[2].next({metadata:{hasPendingWrites:false}});
 assert.equal(changed,1);
 stop();assert.ok(listeners.every(listener=>!listener.active));
});
test('loads only authorized boards and all cards beyond 50',async()=>{
 const remote=new Map([['workspaces/main/boards/b',{name:'Board'}],['workspaces/main/boards/private',{name:'Private'}]]);
 for(let i=0;i<60;i++)remote.set(`workspaces/main/boards/b/cards/c${i}`,{title:'Card',orderKey:String(i).padStart(3,'0'),assigneeIds:['m']});
 remote.set('workspaces/main/boards/b/cards/archived',{title:'Archived',archived:true});
 remote.set('workspaces/main/boards/b/cards/c0/attachments/old',{name:'Old image',archived:true});
 const {api}=await setup(remote);const loaded=await api.loadWorkspace({accessboard:['b'],roster:[]});
 assert.equal(loaded.boards.length,1);assert.equal(loaded.boards[0].cards.length,60);assert.equal(loaded.boards[0].cards[0].assignees[0],'m');
 assert.equal(loaded.boards[0].archivedCards[0].id,'archived');
 assert.equal(loaded.boards[0].cards[0].archivedAttachments[0].id,'old');
 assert.equal(loaded.boards[0].cards[0].attachments.length,0);
});
test('scoped reload keeps other boards and skips known empty child collections',async()=>{
 const remote=new Map([
   ['workspaces/main/boards/a',{name:'A'}],['workspaces/main/boards/b',{name:'B'}],
   ['workspaces/main/boards/a/cards/c',{title:'Before',checklistCount:0,commentCount:0,attachmentCount:0}],
   ['workspaces/main/boards/b/cards/d',{title:'Other',checklistCount:0,commentCount:0,attachmentCount:0}]
 ]);
 const {api,reads}=await setup(remote),account={accessboard:['a','b'],roster:[]};
 const previous=await api.loadWorkspace(account);reads.length=0;
 remote.get('workspaces/main/boards/a/cards/c').title='After';
 const loaded=await api.loadWorkspace(account,{previous,boardIds:['a']});
 assert.equal(loaded.boards.find(board=>board.id==='a').cards[0].title,'After');
 assert.equal(loaded.boards.find(board=>board.id==='b').cards[0].title,'Other');
 assert.ok(reads.every(path=>path.startsWith('workspaces/main/boards/a')));
 assert.ok(reads.every(path=>!path.endsWith('/checklist')&&!path.endsWith('/comments')));
});
test('restores an archived card without touching its children',async()=>{
 const remote=new Map([['workspaces/main/boards/b/cards/c',{title:'Card',archived:true}]]);
 const {api,writes}=await setup(remote);await api.restoreCard('b','c','m');
 assert.equal(writes.length,1);assert.equal(writes[0][0],'update');assert.equal(writes[0][2].archived,false);
 assert.equal(writes[0][2].updatedBy,'m');
});
test('restores an attachment and its parent count in one transaction',async()=>{
 const remote=new Map([['workspaces/main/boards/b/cards/c',{title:'Card',attachmentCount:2}],
   ['workspaces/main/boards/b/cards/c/attachments/a',{name:'Image',archived:true}]]);
 const {api,writes}=await setup(remote);await api.restoreAttachment('b','c','a','m');
 assert.equal(writes.length,2);assert.deepEqual(writes.map(write=>write[1]),[
   'workspaces/main/boards/b/cards/c/attachments/a','workspaces/main/boards/b/cards/c']);
 assert.equal(writes[0][2].archived,false);assert.equal(writes[1][2].attachmentCount,3);
});
test('rejects restoration when the item was already changed',async()=>{
 const remote=new Map([['workspaces/main/boards/b/cards/c',{title:'Card',archived:false}]]);
 const {api,writes}=await setup(remote);await assert.rejects(api.restoreCard('b','c','m'),/已變更/);
 assert.equal(writes.length,0);
});

test('independent concurrent fields merge without overwriting another member edit',async()=>{
 const a=fixture(),b=fixture(),remote=documents(a);
 b.boards[0].cards[0].title='My title';
 remote.get('workspaces/main/boards/b/cards/c').description='Other member description';
 const {api,writes}=await setup(remote);
 await api.persistWorkspace(a,b,'m');
 assert.equal(writes.length,1);
 assert.equal(writes[0][2].title,'My title');
 assert.equal(Object.hasOwn(writes[0][2],'description'),false);
});
test('concurrent checklist toggle rejects without touching parent counts',async()=>{
 const a=fixture(),b=fixture();
 a.boards[0].cards[0].checklist=[{id:'item',text:'Task',done:false}];
 b.boards[0].cards[0].checklist=[{id:'item',text:'Task',done:true}];
 const remote=documents(a);
 remote.get('workspaces/main/boards/b/cards/c/checklist/item').done=true;
 const {api,writes}=await setup(remote);
 await assert.rejects(api.persistWorkspace(a,b,'m'),/其他成員/);
 assert.equal(writes.length,0);
});


test('zero-count attachments are deferred but their archives remain discoverable',async()=>{
 const root='workspaces/main/boards/b',remote=new Map([
  [root,{name:'Board'}],
  [root+'/cards/empty',{title:'Empty',attachmentCount:0,checklistCount:0,commentCount:0}],
  [root+'/cards/empty/attachments/old',{name:'Archived image',archived:true}],
  [root+'/cards/active',{title:'Active',attachmentCount:1,checklistCount:0,commentCount:0}],
  [root+'/cards/active/attachments/image',{name:'Cover',archived:false}],
  [root+'/cards/legacy',{title:'Legacy',checklistCount:0,commentCount:0}],
  [root+'/cards/legacy/attachments/file',{name:'Legacy file'}]
 ]);
 const {api,reads,writes}=await setup(remote);
 const loaded=await api.loadWorkspace({accessboard:['b']});
 assert.equal(reads.filter(path=>path.endsWith('/attachments')).length,2);
 assert.ok(!reads.includes(root+'/cards/empty/attachments'));
 assert.equal(loaded.boards[0].cards.find(c=>c.id==='active').attachments[0].id,'image');
 assert.equal(loaded.boards[0].cards.find(c=>c.id==='legacy').attachments[0].id,'file');
 const before=structuredClone(loaded);reads.length=0;
 const results=await api.loadDeferredAttachmentArchives(loaded.boards[0]);
 assert.deepEqual(Array.from(reads),[root+'/cards/empty/attachments']);
 assert.equal(results[0].files[0].id,'old');
 assert.deepEqual(structuredClone(loaded),before);
 // UI-only hydration must never produce writes or archive active attachments.
 const card=loaded.boards[0].cards.find(c=>c.id==='empty');
 card.archivedAttachments=results[0].files;card.attachmentArchiveLoaded=true;
 await api.persistWorkspace(before,loaded,'m');assert.equal(writes.length,0);
});
test('600 zero-attachment cards require no attachment queries during initial load',async()=>{
 const root='workspaces/main/boards/b',remote=new Map([[root,{name:'Board'}]]);
 for(let i=0;i<600;i++)remote.set(root+'/cards/'+i,{title:'Card',attachmentCount:0,checklistCount:0,commentCount:0});
 const {api,reads}=await setup(remote);await api.loadWorkspace({accessboard:['b']});
 assert.equal(reads.length,3);assert.ok(!reads.some(path=>path.endsWith('/attachments')));
});

test('first child reload uses current server counts even when the live query view still has zero',async()=>{
 const root='workspaces/main/boards/b',remote=new Map([[root,{name:'Board'}],[root+'/cards/c',{title:'Card',commentCount:0,checklistCount:0,attachmentCount:0}]]);
 const {api,writes}=await setup(remote),account={accessboard:['b']};
 const before=await api.loadWorkspace(account),after=structuredClone(before);
 after.boards[0].cards[0].comments.push({id:'comment',text:'First',userId:'m'});
 after.boards[0].cards[0].checklist.push({id:'task',text:'First',done:false});
 await api.persistWorkspace(before,after,'m');
 for(const [kind,path,payload] of writes){if(kind==='set')remote.set(path,payload);else if(kind==='update')Object.assign(remote.get(path),payload);}
 const loaded=await api.loadWorkspace(account),card=loaded.boards[0].cards[0];
 assert.equal(card.commentCount,1);assert.equal(card.checklistCount,1);
 assert.equal(card.comments[0].text,'First');assert.equal(card.checklist[0].text,'First');
});
test('gantt reads only authorized board cards and checklist, without comments or attachments',async()=>{
 const root='workspaces/main/boards/b';
 const remote=new Map([[root,{name:'Allowed'}],[root+'/cards/c',{title:'Task',checklistCount:1,commentCount:2,attachmentCount:1}],
 [root+'/cards/c/checklist/t',{text:'10/31 完成'}],[root+'/cards/c/comments/private',{text:'not needed'}],
 ['workspaces/main/boards/private',{name:'Private'}]]);
 const {api,reads}=await setup(remote);
 const data=await api.loadWorkspace({accessboard:['b']},{content:'gantt'});
 assert.equal(data.boards[0].cards[0].checklist[0].text,'10/31 完成');
 assert.ok(reads.every(path=>path.startsWith(root)&&!path.endsWith('/comments')&&!path.endsWith('/attachments')));
});
test('deadline transaction updates only due and metadata, preserving unrelated fields',async()=>{
 const root='workspaces/main/boards/b',path=root+'/cards/c',remote=new Map([[root,{name:'Board'}],[path,{title:'Concurrent title',assigneeIds:['m'],due:'2026-10-31'}]]);
 const {api,writes}=await setup(remote);const actor={memberId:'m',workspaceRole:'viewer',accessboard:['b']};
 const saved=await api.updateCardDeadline(actor,'b','c','2026-11-06T17:30:00+08:00','2026-10-31');
 assert.equal(saved.due,'2026-11-06T17:30:00+08:00');assert.deepEqual(Object.keys(writes[0][2]).sort(),['due','updatedAt','updatedBy']);
 assert.equal(writes[0][2].updatedBy,'m');
});
test('deadline transaction rejects changed deadlines, removed assignees and archived content',async()=>{
 const root='workspaces/main/boards/b',path=root+'/cards/c',actor={memberId:'m',workspaceRole:'viewer',accessboard:['b']};
 for(const [board,card,expected] of [[{},{assigneeIds:['m'],due:'changed'},'conflict'],[{}, {assigneeIds:[]},'assignment'],[{archived:true},{assigneeIds:['m']},'archive'],[{}, {assigneeIds:['m'],archived:true},'archive']]) {
  const {api,writes}=await setup(new Map([[root,board],[path,card]]));
  await assert.rejects(api.updateCardDeadline(actor,'b','c','',''));assert.equal(writes.length,0,expected);
 }
});
test('label changes merge concurrent unrelated labels and reject conflicting color edits',async()=>{
 const root='workspaces/main/boards/b',actor={memberId:'m',workspaceRole:'viewer',accessboard:['b']};
 const remote=new Map([[root,{name:'Board',labelDefinitions:{a:{name:'A',color:'#ffffff'},b:{name:'B',color:'#000000'}}}]]);
 const {api,writes}=await setup(remote);
 const definitions=await api.saveBoardLabel(actor,'b','a',{name:'A',color:'#123456'},{name:'A',color:'#ffffff'});
 assert.equal(definitions.b.name,'B');assert.equal(writes.length,1);assert.deepEqual(Object.keys(writes[0][2]),['labelDefinitions','labelEditId']);
 await assert.rejects(api.saveBoardLabel(actor,'b','a',{name:'A',color:'#123456'},{name:'A',color:'#999999'}),/其他人/);
});

test('admin deadline edits do not require assignment and retain access and conflict guards',async()=>{
 const root='workspaces/main/boards/b',path=root+'/cards/c',actor={memberId:'admin',workspaceRole:'admin',accessboard:['b']};
 for(const archived of [false,true]) {
  const {api,writes}=await setup(new Map([[root,{archived}],[path,{title:'Card',assigneeIds:['other'],due:'old'}]]));
  await api.updateCardDeadline(actor,'b','c','','old');
  assert.deepEqual(Object.keys(writes[0][2]).sort(),['due','updatedAt','updatedBy']);
  assert.equal(writes[0][2].updatedBy,'admin');
  await assert.rejects(api.updateCardDeadline({...actor,accessboard:[]},'b','c','','old'),/存取權限/);
  await assert.rejects(api.updateCardDeadline(actor,'b','c','','stale'),/其他人修改/);
 }
 for(const [board,card] of [[{deleting:true},{}],[{},{deleting:true}],[{},{archived:true}]]) {
  const {api,writes}=await setup(new Map([[root,board],[path,card]]));
  await assert.rejects(api.updateCardDeadline(actor,'b','c','',''));
  assert.equal(writes.length,0);
 }
});

test('partial deadline transaction stores original components and checks raw-input conflicts',async()=>{
 const root='workspaces/main/boards/b',path=root+'/cards/c',remote=new Map([[root,{}],[path,{title:'Card',assigneeIds:['m'],due:''}]]);
 const {api,writes}=await setup(remote),actor={memberId:'m',workspaceRole:'viewer',accessboard:['b']};
 const raw=deadlineParts('',{year:'2026',month:'10',hour:'09',period:'PM'});
 await api.updateCardDeadline(actor,'b','c','2026-10-31T21:59:00+08:00','',raw);
 assert.equal(writes[0][2].dueParts.day,'');assert.equal(writes[0][2].dueParts.minute,'');
 remote.set(path,{title:'Card',assigneeIds:['m'],due:'',dueParts:{...raw,minute:'59'}});
 await assert.rejects(api.updateCardDeadline(actor,'b','c','2026-10-31T21:59:00+08:00','',raw,raw),/輸入已被其他人修改/);
});

test('checklist drag order is persisted and restored on workspace reload',async()=>{
 const before=fixture();before.boards[0].cards[0].checklist=[{id:'a',text:'A',done:false},{id:'b',text:'B',done:true},{id:'c',text:'C',done:false}];
 const after=structuredClone(before);after.boards[0].cards[0].checklist=placeChecklist(after.boards[0].cards[0].checklist,'c','','a');
 const remote=documents(before),{api,writes}=await setup(remote);
 await api.persistWorkspace(before,after,'owner');
 for(const [type,path,payload] of writes){if(type==='update')remote.set(path,{...remote.get(path),...payload});else if(type==='set')remote.set(path,payload);}
 const loaded=await api.loadWorkspace({accessboard:['b']});
 const items=loaded.boards[0].cards[0].checklist;
 assert.deepEqual(Array.from(items,item=>item.id),['c','a','b']);assert.equal(items[2].done,true);
});

test('editing legacy blanks and reordered date maps does not cause a false conflict',async()=>{
 const root='workspaces/main/boards/b',path=root+'/cards/c';
 const remote=new Map([[root,{name:'Test'}],[path,{title:'Legacy',description:null,due:null,dueParts:{year:'2026',month:'10'}}]]);
 const {api,writes}=await setup(remote);
 const before=await api.loadWorkspace({accessboard:['b']}),after=structuredClone(before);
 Object.assign(after.boards[0].cards[0],{description:'new',labels:['red'],due:'2026-12-31T23:59:00+08:00',dueParts:{year:'2026',month:'12'}});
 remote.get(path).dueParts={month:'10',year:'2026'};
 await api.persistWorkspace(before,after,'m');
 assert.equal(writes.length,1);assert.equal(writes[0][2].description,'new');
 remote.get(path).dueParts.month='11';
 await assert.rejects(api.persistWorkspace(before,after,'m'),/其他成員/);
});
test('a checklist toggle tolerates unrelated parent updates but rejects archived or deleting cards',async()=>{
 const a=fixture(),path='workspaces/main/boards/b/cards/c';
 a.boards[0].cards[0].checklist=[{id:'t',text:'test',done:false}];
 const b=structuredClone(a);b.boards[0].cards[0].checklist[0].done=true;
 const remote=documents(a);Object.assign(remote.get(path),{title:'Other edit',updatedAt:'new'});
 const {api,writes}=await setup(remote);
 await api.persistWorkspace(a,b,'m');
 assert.deepEqual(Object.keys(writes.find(w=>w[1]===path)[2]).sort(),['updatedAt','updatedBy']);
 for(const field of ['archived','deleting']){
   remote.get(path)[field]=true;
   await assert.rejects(api.persistWorkspace(a,b,'m'),/封存或正在刪除/);
   delete remote.get(path)[field];
 }
 assert.equal(writes.length,2);
});
