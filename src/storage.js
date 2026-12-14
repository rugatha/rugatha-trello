import {deadlineParts,resolveDeadline} from './deadline.js';
import { firestore } from './auth.js';
import { collection, doc, onSnapshot, runTransaction } from 'https://www.gstatic.com/firebasejs/12.19.0/firebase-firestore.js';
import {getFirestore as getReadFirestore, doc as readDoc, collection as readCollection, getDoc, getDocs} from 'https://www.gstatic.com/firebasejs/12.19.0/firebase-firestore-lite.js';
import { documents, changes } from './workspace-data.js';
import { compareOrderKey } from './order-key.js';
// One-shot reads use REST, independent of the live SDK's already-current query view.
// The same Firebase app supplies Authentication and enforces the same security rules.
const readFirestore = getReadFirestore(firestore.app);
const root = 'workspaces/main/boards';
const ordered = items => items.sort((a,b) => compareOrderKey(a.orderKey,b.orderKey));
async function rows(path) {
  const snapshot = await getDocs(readCollection(readFirestore, path));
  return ordered(snapshot.docs.map(item => ({...item.data(), id:item.id})));
}
export async function loadWorkspace(account, {previous,boardIds,content}={}) {
  const saved = new Map(previous?.boards?.map(board => [board.id,board]) || []);
  const reload = boardIds ? new Set(boardIds) : null;
  const boards = await Promise.all([...new Set(account.accessboard || [])].map(async id => {
    if(reload && !reload.has(id) && saved.has(id))return saved.get(id);
    const path = `${root}/${id}`;
    const snapshot = await getDoc(readDoc(readFirestore, path));
    if (!snapshot.exists()) return null;
    const [columns, cards] = await Promise.all([rows(`${path}/columns`), rows(`${path}/cards`)]);
    // Fetch in small groups to avoid flooding the connection with subcollection requests.
    const visible = cards.filter(card => !card.archived);
    const archivedCards = cards.filter(card => card.archived).map(({id,title,columnId,deleting}) => ({id,title,columnId,...(deleting?{deleting:true}:{})}));
    for (let start=0; start<visible.length; start+=10) {
      await Promise.all(visible.slice(start,start+10).map(async card => {
        [card.checklist, card.comments, card.attachments] = await Promise.all(
          ['checklist','comments','attachments'].map(type =>
            content==='gantt' && type!=='checklist' || type==='checklist' && card.checklistCount===0 || type==='comments' && card.commentCount===0 || type==='attachments' && card.attachmentCount===0
              ? [] : rows(`${path}/cards/${card.id}/${type}`)));
        card.attachmentArchiveLoaded = card.attachmentCount!==0;
        card.archivedAttachments = card.attachments.filter(item => item.archived).map(({id,name}) => ({id,name}));
        card.attachments = card.attachments.filter(item => !item.archived);
        card.comments.sort((a,b)=>String(a.at).localeCompare(String(b.at)));
        card.comments.forEach(item => { item.userId = item.memberId; });
        card.assignees = card.assigneeIds || [];
        card.labels ||= []; card.description ||= ''; card.due ||= '';
      }));
    }
    return {...snapshot.data(), id, columns, cards:visible, archivedCards};
  }));
  return {version:1, users:account.roster || [], boards:ordered(boards.filter(Boolean)), activeBoard:null};
}
// Zero active attachments does not imply an empty archive. Fetch those collections
// only when the board archive is opened; never change editable card data here.
export async function loadDeferredAttachmentArchives(board) {
  const result = [];
  const deferred = board.cards.filter(card => card.attachmentArchiveLoaded === false);
  for (let start=0; start<deferred.length; start+=10) {
    result.push(...await Promise.all(deferred.slice(start,start+10).map(async card => {
      const files = await rows(`${root}/${board.id}/cards/${card.id}/attachments`);
      return {cardId:card.id, files:files.filter(file=>file.archived).map(({id,name})=>({id,name}))};
    })));
  }
  return result;
}
export function subscribeWorkspace(account, onChange, onError) {
  const unsubscribe = [];
  for (const id of new Set(account.accessboard || [])) {
    const path = `${root}/${id}`;
    for (const ref of [doc(firestore,path),collection(firestore,`${path}/columns`),collection(firestore,`${path}/cards`)]) {
      let initial = true;
      unsubscribe.push(onSnapshot(ref, snapshot => {
        if (snapshot.metadata.hasPendingWrites) return;
        if (initial) { initial = false; return; }
        onChange(id);
      }, onError));
    }
  }
  return () => unsubscribe.forEach(stop => stop());
}
export async function restoreCard(boardId, cardId, memberId) {
  const ref = doc(firestore, `${root}/${boardId}/cards/${cardId}`);
  await runTransaction(firestore, async transaction => {
    const snapshot = await transaction.get(ref);
    if (!snapshot.exists() || snapshot.data().archived !== true) throw new Error('牌卡已變更，請重新整理');
    transaction.update(ref, {archived:false, updatedBy:memberId, updatedAt:new Date().toISOString()});
  });
}
export async function restoreAttachment(boardId, cardId, attachmentId, memberId) {
  const cardRef = doc(firestore, `${root}/${boardId}/cards/${cardId}`);
  const attachmentRef = doc(firestore, `${root}/${boardId}/cards/${cardId}/attachments/${attachmentId}`);
  await runTransaction(firestore, async transaction => {
    const [card, attachment] = await Promise.all([transaction.get(cardRef), transaction.get(attachmentRef)]);
    if (!card.exists() || card.data().archived || !attachment.exists() || attachment.data().archived !== true) {
      throw new Error('附件或牌卡已變更，請重新整理');
    }
    transaction.update(attachmentRef, {archived:false});
    transaction.update(cardRef, {
      attachmentCount: (card.data().attachmentCount || 0) + 1,
      updatedBy:memberId, updatedAt:new Date().toISOString()
    });
  });
}
// REST and the transaction SDK can return map keys in different orders.
function sameValue(a,b) {
  if (a===b) return true;
  if (!a || !b || typeof a!=='object' || typeof b!=='object' || Array.isArray(a)!==Array.isArray(b)) return false;
  const keys=Object.keys(a);
  return keys.length===Object.keys(b).length && keys.every(key=>Object.hasOwn(b,key)&&sameValue(a[key],b[key]));
}
function matchesStoredField(op,remote,key) {
  const value=remote[key],expected=op.before[key];
  if (sameValue(value,expected)) return true;
  // loadWorkspace supplies defaults that may be absent/null in imported cards.
  if (value!=null) return false;
  if (key==='id') return expected===op.path.split('/').at(-1);
  if (!/\/cards\/[^/]+$/.test(op.path)) return false;
  if (['description','due'].includes(key)) return expected==='';
  if (['labels','assigneeIds'].includes(key)) return Array.isArray(expected)&&!expected.length;
  return ['checklistCount','commentCount','attachmentCount'].includes(key) && expected===0;
}
export async function persistWorkspace(before, after, memberId) {
  const beforeDocs = documents(before), afterDocs = documents(after);
  const operations = changes(beforeDocs, afterDocs);
  // Child-only edits must notify the card listener too.
  const parentPaths = new Set(operations.map(op => op.path));
  for (const op of [...operations]) {
    const match = op.path.match(/^(.*\/cards\/[^/]+)\/(?:checklist|comments|attachments)\/[^/]+$/);
    const path = match?.[1];
    if (path && !parentPaths.has(path) && afterDocs.has(path)) {
      // Only touch the parent's metadata. A teammate editing a different item
      // also changes updatedAt, but does not conflict with this child edit.
      operations.push({path,before:beforeDocs.get(path),after:afterDocs.get(path),patch:{}});
      parentPaths.add(path);
    }
  }
  if (!operations.length) return [];
  if (operations.length > 400) throw new Error('此次變更過大，請分次操作');
  const updatedAt = new Date().toISOString();
  const committedCards = operations.filter(op=>op.after && /\/cards\/[^/]+$/.test(op.path))
    .map(op=>({boardId:op.path.split('/')[3],cardId:op.path.split('/')[5],updatedAt,
      createdBy:op.before?null:memberId}));
  await runTransaction(firestore, async transaction => {
    const snapshots = await Promise.all(operations.map(op => transaction.get(doc(firestore, op.path))));
    operations.forEach((op,index) => {
      const snapshot = snapshots[index];
      if (op.before ? !snapshot.exists() : snapshot.exists()) throw new Error('資料已變更，請重新整理後再試');
      const remote = snapshot.data() || {};
      if (/\/cards\/[^/]+$/.test(op.path) && (remote.archived || remote.deleting)) {
        throw new Error('牌卡已封存或正在刪除，請重新整理');
      }
      for (const key of Object.keys(op.patch || op.before || {})) {
        if (op.before && !matchesStoredField(op,remote,key)) {
          throw new Error('其他成員已修改此資料，請重新整理後再試');
        }
      }
    });
    operations.forEach(op => {
      const ref = doc(firestore, op.path);
      if (!op.after) {
        if (/\/cards\/[^/]+(?:\/attachments\/[^/]+)?$/.test(op.path)) {
          transaction.update(ref, {archived:true, updatedBy:memberId});
        } else transaction.delete(ref);
      } else {
        const payload = {...op.patch};
        if (/\/cards\/[^/]+$/.test(op.path)) {
          payload.updatedBy = memberId;
          payload.updatedAt = updatedAt;
          if (!op.before) payload.createdBy = memberId;
        }
        if (op.before) transaction.update(ref,payload);
        else transaction.set(ref,payload);
      }
    });
  });
  return committedCards;
}

// Only the deadline and write metadata change; unrelated concurrent card edits are preserved.
export async function updateCardDeadline(account, boardId, cardId, due, expectedDue, dueParts, expectedDueParts) {
  if (account?.readOnly || !account?.memberId || !account.workspaceRole || !account.accessboard?.includes(boardId)) throw Error('尚未取得牌卡存取權限');
  if (typeof due !== 'string' || due && (!/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:00\+08:00$/.test(due) || !Number.isFinite(Date.parse(due)))) throw Error('截止日期格式無效');
  if(dueParts && resolveDeadline(deadlineParts('',dueParts)).due!==due)throw Error('截止日期與輸入不一致');
  const boardRef = doc(firestore, `${root}/${boardId}`), cardRef = doc(firestore, `${root}/${boardId}/cards/${cardId}`);
  return runTransaction(firestore, async transaction => {
    const [board, card] = await Promise.all([transaction.get(boardRef), transaction.get(cardRef)]);
    const data = card.data();
    if (!board.exists() || (board.data().archived && account.workspaceRole !== 'admin') || board.data().deleting || !card.exists() || data.archived || data.deleting) throw Error('看板或牌卡已封存、刪除或無法存取');
    if (account.workspaceRole !== 'admin' && !data.assigneeIds?.includes(account.memberId)) throw Error('只有全站管理員或此牌卡的負責人可以修改截止日期');
    if ((data.due || '') !== (expectedDue || '')) throw Error('截止日期已被其他人修改，請關閉視窗並重新整理');
    if(dueParts && JSON.stringify(deadlineParts('',data.dueParts))!==JSON.stringify(deadlineParts('',expectedDueParts)))throw Error('截止日期輸入已被其他人修改，請重新整理');
    const updatedAt = new Date().toISOString(),patch={due,updatedAt,updatedBy:account.memberId,...(dueParts?{dueParts}:{})};
    transaction.update(cardRef,patch);
    return {due,updatedAt,...(dueParts?{dueParts}:{})};
  });
}

export async function saveBoardLabel(account, boardId, labelId, definition, expected) {
  if(account?.readOnly||!account?.memberId||!account.workspaceRole||!account.accessboard?.includes(boardId))throw Error('尚未取得看板權限');
  if(!/^[A-Za-z0-9_-]{1,128}$/.test(labelId)||typeof definition?.name!=='string'||!definition.name.trim()||definition.name.length>40||!/^#[0-9a-f]{6}$/i.test(definition.color))throw Error('標籤格式無效');
  const ref=doc(firestore,`${root}/${boardId}`);
  return runTransaction(firestore,async transaction=>{
    const snapshot=await transaction.get(ref),board=snapshot.data();
    if(!snapshot.exists()||board.archived||board.deleting)throw Error('看板已封存、刪除或無法存取');
    const definitions=board.labelDefinitions||{};
    if(!sameValue(definitions[labelId]||null,expected||null))throw Error('標籤已被其他人修改，請重新開啟標籤管理');
    if(Object.entries(definitions).some(([id,label])=>id!==labelId&&label.name===definition.name))throw Error('看板已有同名標籤');
    const next={...definitions,[labelId]:{...(definitions[labelId]||{}),name:definition.name.trim(),color:definition.color.toLowerCase()}};
    if(Object.keys(next).length>200)throw Error('每個看板最多 200 個標籤');
    transaction.update(ref,{labelDefinitions:next,labelEditId:labelId});return next;
  });
}
