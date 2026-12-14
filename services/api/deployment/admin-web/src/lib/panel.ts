import {createContext,useContext} from 'react';

export type Page = 'overview'|'accounts'|'super'|'feedback'|'resources'|'knowledge';
export const PanelContext=createContext<{knowledgeStart:string|null;go:(page:Page)=>void}|null>(null);
export function usePanel(){
  const value=useContext(PanelContext);
  if(!value)throw Error('后台尚未登录。');
  return value;
}
let csrf='';
export function sessionToken(value:string){csrf=value;}
export class PanelError extends Error {
  constructor(public status:number){super(status===401?'登录已失效，请重新登录。':status===429?'尝试过于频繁，请稍后再试。':'请求未完成，请刷新后重试。');}
}
export async function api<T>(path:string,body?:unknown,signal?:AbortSignal):Promise<T>{
  const token=csrf;
  const headers:Record<string,string>={'X-Requested-With':'DuliAdmin'};
  if(token)headers['X-CSRF-Token']=token;
  if(body!==undefined)headers['Content-Type']='application/json';
  const response=await fetch('/admin/api/'+path,{method:body===undefined?'GET':'POST',headers,
    body:body===undefined?undefined:JSON.stringify(body),cache:'no-store',credentials:'same-origin',
    signal:signal?AbortSignal.any([signal,AbortSignal.timeout(45000)]):AbortSignal.timeout(45000)});
  if(response.status===401&&token&&csrf===token&&path!=='login'){
    sessionToken('');window.dispatchEvent(new Event('duli-session-ended'));
  }
  if(!response.ok)throw new PanelError(response.status);
  return response.json() as Promise<T>;
}
