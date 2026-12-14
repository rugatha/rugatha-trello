import {attachmentBlobURL,releaseAttachmentURL,uploadAttachment,clearAttachmentAccess} from './attachment-client.js';
const previews=new Map();
let observer;
function releasePreview(img,entry){
 observer?.unobserve(img);if(entry.url)releaseAttachmentURL(entry.url);delete img.dataset.loading;previews.delete(img);
}
export function clearAttachmentUI(){closeImageViewer();for(const [img,entry] of previews){releasePreview(img,entry);img.removeAttribute('src');}observer?.disconnect();clearAttachmentAccess();}
function loadPreview(img,entry){
 observer?.unobserve(img);
 if(!img.isConnected){releasePreview(img,entry);return;}
 if(entry.loading)return;entry.loading=true;
 attachmentBlobURL({storagePath:img.dataset.storagePath},{preview:true}).then(url=>{
  if(previews.get(img)!==entry||!img.isConnected){releaseAttachmentURL(url);return;}
  entry.url=url;img.src=url;
 }).catch(()=>{if(previews.get(img)===entry&&img.isConnected){img.alt+='（預覽無法載入，請重新開啟重試）';img.removeAttribute('src');}});
}
export function hydrateAttachmentImages(root=document){
 for(const [img,entry] of previews)if(!img.isConnected)releasePreview(img,entry);
 if(!observer&&typeof IntersectionObserver!=='undefined')observer=new IntersectionObserver(entries=>{
  for(const {target:img,isIntersecting} of entries){const entry=previews.get(img);if(isIntersecting&&entry)loadPreview(img,entry);}
 },{rootMargin:'160px'});
 root.querySelectorAll('img[data-storage-path]').forEach(img=>{
  if(previews.has(img))return;img.dataset.loading='true';
  const entry={url:null,loading:false};previews.set(img,entry);
  if(observer)observer.observe(img);else loadPreview(img,entry);
 });
}
export async function downloadAttachment(attachment){
 const url=await attachmentBlobURL(attachment),link=document.createElement('a');
 link.href=url;link.download=attachment.name;link.click();setTimeout(()=>releaseAttachmentURL(url),1000);
}
export function bindAttachmentUpload({input,status,retry,boardId,cardId,canEdit,isCurrent=()=>true,busy,complete}){
 let pending=[],running=false;
 const run=async()=>{
  if(running||!isCurrent()||!canEdit())return;running=true;retry.hidden=true;busy(true);
  try{
   while(pending.length){if(!isCurrent())throw Error('存取權限已變更，已停止上傳');const item=pending[0];status.textContent=`正在上傳 ${item.file.name}…`;
    await uploadAttachment(item.file,boardId,cardId,item.id,percent=>{if(status.isConnected)status.textContent=`${item.file.name} · ${percent}%`;});
    if(!isCurrent())throw Error('存取權限已變更，已停止上傳');pending.shift();
   }
   status.textContent='附件已儲存';busy(false);await complete();
  }catch(error){if(status.isConnected){status.textContent='附件未確認完成：'+error.message;retry.hidden=false;}}
  finally{running=false;busy(false);}
 };
 input.onchange=()=>{if(running)return;pending=Array.from(input.files).map(file=>({file,id:crypto.randomUUID()}));input.value='';run();};
 retry.onclick=run;
}

// Keep the full-size image independent of the thumbnail's lifetime. Private
// images share the authorized preview cache, but own a separate object URL.
let viewerSession=null;
function releaseViewerImage(session){
 session.request++;
 if(session.url)releaseAttachmentURL(session.url);
 session.url=null;
 session.stage.replaceChildren();
}
function closeImageViewer(){
 const session=viewerSession;
 if(!session)return;
 viewerSession=null;
 releaseViewerImage(session);
 session.dialog.close();
 session.dialog.replaceChildren();
 session.dialog.onkeydown=session.dialog.onclick=session.dialog.onclose=null;
}
export function openImageViewer(images,start,download){
 if(!images[start])return;
 closeImageViewer();
 const dialog=document.querySelector('#imageViewer');
 dialog.innerHTML=`<header><strong id="imageName"></strong><span id="imageIndex"></span>
   <button type="button" id="closeImage" aria-label="關閉圖片">✕</button></header>
   <div class="image-stage"></div>
   <footer><button type="button" id="previousImage" aria-label="上一張圖片">←</button>
   <button type="button" id="zoomImage" aria-pressed="false">放大</button>
   <button type="button" id="downloadImage">下載</button>
   <button type="button" id="nextImage" aria-label="下一張圖片">→</button></footer>
   <div id="imageStatus" role="status"></div>`;
 const find=selector=>dialog.querySelector(selector);
 const stage=find('.image-stage'),status=find('#imageStatus'),zoom=find('#zoomImage');
 const session=viewerSession={dialog,stage,request:0,url:null};
 let index=start;
 const setZoom=large=>{
   stage.classList.toggle('zoomed',large);
   zoom.textContent=large?'符合視窗':'放大';
   zoom.setAttribute('aria-pressed',String(large));
 };
 zoom.onclick=()=>setZoom(!stage.classList.contains('zoomed'));
 const show=async next=>{
   index=(next+images.length)%images.length;
   releaseViewerImage(session);
   const request=session.request,attachment=images[index];
   const current=()=>session.request===request;
   find('#imageName').textContent=attachment.name;
   find('#imageIndex').textContent=(index+1)+' / '+images.length;
   find('#downloadImage').textContent=attachment.url&&!attachment.storagePath?'開啟原始連結':'下載';
   status.textContent='正在載入圖片…';zoom.disabled=true;setZoom(false);
   const img=document.createElement('img');
   img.alt=attachment.name;img.referrerPolicy='no-referrer';
   img.onload=()=>{if(current()){status.textContent='';zoom.disabled=false;}};
   img.onerror=()=>{if(current()){stage.replaceChildren();status.textContent='圖片無法載入，請重開或查看原始附件。';}};
   img.onclick=zoom.onclick;
   stage.replaceChildren(img);
   if(!attachment.storagePath){img.src=attachment.src;return;}
   try{
     const url=await attachmentBlobURL(attachment,{preview:true});
     if(!current()){releaseAttachmentURL(url);return;}
     session.url=url;img.src=url;
   }catch{img.onerror();}
 };
 for(const [selector,delta] of [['#previousImage',-1],['#nextImage',1]]){
   const button=find(selector);
   button.hidden=images.length<2;button.onclick=()=>show(index+delta);
 }
 find('#downloadImage').onclick=async()=>{
   const request=session.request;
   try{await download(images[index]);}
   catch(error){if(request===session.request)status.textContent='無法下載：'+error.message;}
 };
 find('#closeImage').onclick=closeImageViewer;
 dialog.onkeydown=event=>{
   if(images.length>1&&['ArrowLeft','ArrowRight'].includes(event.key)){
     event.preventDefault();show(index+(event.key==='ArrowRight'?1:-1));
   }
 };
 dialog.onclick=event=>{if(event.target===dialog)closeImageViewer();};
 dialog.onclose=()=>{if(!dialog.open)closeImageViewer();};
 dialog.showModal();show(start);
}
