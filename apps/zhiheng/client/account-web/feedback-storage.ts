import type { FeedbackPending,FeedbackReceipt } from '../../../../packages/contracts/src/cloud-feedback';

let database:Promise<IDBDatabase>|undefined;
export class FeedbackStorageError extends Error {constructor(message:string,readonly code:string){super(message);}}
function open(){
 if(!database)database=new Promise<IDBDatabase>((resolve,reject)=>{const request=indexedDB.open('duli-cloud-feedback-recovery',1);request.onupgradeneeded=()=>{request.result.createObjectStore('pending');request.result.createObjectStore('archive');};request.onsuccess=()=>resolve(request.result);request.onerror=()=>reject(request.error);request.onblocked=()=>reject(new Error('反馈恢复记录被其他页面占用。'));}).catch(error=>{database=undefined;throw error;});return database;
}
export async function readFeedbackPending(scope:string):Promise<FeedbackPending|null>{
 const db=await open();return new Promise((resolve,reject)=>{const tx=db.transaction('pending','readonly'),request=tx.objectStore('pending').get(scope);tx.oncomplete=()=>resolve(request.result??null);tx.onerror=tx.onabort=()=>reject(tx.error??new Error('无法读取反馈原请求。'));});
}
export async function reserveFeedback(scope:string,pending:FeedbackPending){
 const db=await open();return new Promise<void>((resolve,reject)=>{const tx=db.transaction('pending','readwrite'),store=tx.objectStore('pending'),request=store.get(scope);let occupied=false;
 request.onsuccess=()=>{if(request.result){occupied=true;tx.abort();}else store.add(pending,scope);};tx.oncomplete=()=>resolve();tx.onabort=tx.onerror=()=>reject(new FeedbackStorageError(occupied?'已有待确认的反馈原请求。':'无法保存反馈原请求，本次没有发送。',occupied?'FEEDBACK_RESULT_PENDING':'FEEDBACK_STORAGE_UNAVAILABLE'));});
}
export async function deliverFeedback(scope:string,original:FeedbackPending,receipt:FeedbackReceipt){
 const db=await open();return new Promise<void>((resolve,reject)=>{const tx=db.transaction('pending','readwrite'),store=tx.objectStore('pending'),request=store.get(scope);let changed=false;
 request.onsuccess=()=>{const saved=request.result as FeedbackPending|undefined;if(!saved||saved.command.operationId!==original.command.operationId||saved.requestHash!==original.requestHash||saved.receipt&&JSON.stringify(saved.receipt)!==JSON.stringify(receipt)){changed=true;tx.abort();}else store.put({...saved,receipt},scope);};tx.oncomplete=()=>resolve();tx.onabort=tx.onerror=()=>reject(changed?new Error('反馈原请求或回执已变化。'):tx.error??new Error('无法保存反馈回执，原请求继续保留。'));});
}
export async function finishFeedback(scope:string,operationId:string,archiveGeneration?:string){
 const db=await open();return new Promise<void>((resolve,reject)=>{const tx=db.transaction(archiveGeneration?['pending','archive']:['pending'],'readwrite'),store=tx.objectStore('pending'),request=store.get(scope);let invalid=false;
 request.onsuccess=()=>{const pending=request.result as FeedbackPending|undefined;if(!pending||pending.command.operationId!==operationId||(!archiveGeneration&&!pending.receipt)){invalid=true;tx.abort();return;}if(archiveGeneration)tx.objectStore('archive').put({scope,...pending,status:'UNKNOWN_ARCHIVED',replacementGeneration:archiveGeneration,retiredAt:new Date().toISOString()},scope+'|'+operationId);store.delete(scope);};tx.oncomplete=()=>resolve();tx.onabort=tx.onerror=()=>reject(invalid?new Error('请先核对原反馈回执或恢复代次。'):tx.error??new Error('反馈收件状态保存失败。'));});
}
