import {useLayoutEffect} from 'react';
import type {AssistantContext} from '../../shared/product-assistant';
export type AssistantSurface = {
  title?:string;
  question?:AssistantContext['question'];
  asset?:AssistantContext['asset'];
  workflow?:AssistantContext['workflow'];
  failures?:{id:string;name:string;message:string}[];
  retry?:(id:string)=>boolean;
  retryable?:string[];
  compare?:(signal:AbortSignal)=>Promise<string>;
};
export function useAssistantSurface(snapshot:()=>AssistantSurface){
  useLayoutEffect(()=>{
    const read=(e:Event)=>(e as CustomEvent<(s:AssistantSurface)=>void>).detail(snapshot());
    window.addEventListener('duli:assistant-context',read);
    window.dispatchEvent(new Event('duli:assistant-context-changed'));
    return ()=>{window.removeEventListener('duli:assistant-context',read);};
  },[snapshot]);
}
export function readSurface(){
  let data:AssistantSurface={};
  window.dispatchEvent(new CustomEvent('duli:assistant-context',{detail:(s:AssistantSurface)=>{data=s;}}));
  return data;
}
export const toggleAssistant=()=>window.dispatchEvent(new Event('duli:assistant-toggle'));

