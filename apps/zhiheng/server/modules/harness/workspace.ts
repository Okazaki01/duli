import type {LearningTopic,QuestionRef} from '../../../shared/harness';
import type {PresetSnapshot} from '../../../shared/agent-presets';
import {randomUUID} from 'node:crypto';
import {join} from 'node:path';
import {bindWorkspace,checkWorkspace,type WorkspaceRoot} from './files';
import type {createStore} from '../../storage';
import {seal,unseal} from '../model-gateway/security';
import {fingerprint,runtimeTools} from './protocol';
import {engineOf,type HarnessEngine,harnessProjectSchema,harnessConversationSchema,harnessConversationUpdateSchema,harnessDraftSchema,type HarnessProject,type HarnessConversation,type HarnessCandidate} from '../../../shared/harness';

export function harnessWorkspace(store:ReturnType<typeof createStore>,key:Buffer,options:{learningTopic?:(question?:QuestionRef,classroomId?:string)=>LearningTopic|undefined;rootDir?:string;canPickDirectory?:boolean;authorizeCustomWorkspace?:()=>void}={}){
 const projects=store.scope<{id:string;encrypted:string}>('p43.private.projects'),chats=store.scope<{id:string;encrypted:string}>('p43.private.conversations'),drafts=store.scope<{id:string;encrypted:string}>('p43.private.candidates');
 const operations=store.scope<{id:string;hash:string;resultId:string}>('p43.private.operations');
 type ProjectRecord=HarnessProject&{root?:WorkspaceRoot};
 const roots=store.scope<{id:string;encrypted:string}>('p43.private.workspace_roots');
 const decode=<T>(r:{id:string;encrypted:string}):T=>JSON.parse(unseal(r.encrypted,key,r.id));
 const encode=<T extends {id:string}>(v:T)=>({id:v.id,encrypted:seal(JSON.stringify(v),key,v.id)});
 function projectExists(id:string|null){if(id&&!projects.get(id))throw Error('HARNESS_PROJECT_NOT_FOUND');}
 function conversation(id:string){const r=chats.get(id);if(!r)throw Error('HARNESS_CONVERSATION_NOT_FOUND');return decode<HarnessConversation>(r);}
 function once<T>(scope:string,operationId:string,raw:unknown,create:()=>T,read:(id:string)=>T,authorize?:()=>void):T{
  return store.transaction(()=>{authorize?.();const id=scope+':'+operationId,hash=fingerprint(raw),old=operations.get(id);if(old){if(old.hash!==hash)throw Error('IDEMPOTENCY_CONFLICT');return read(old.resultId);}const value=create() as T&{id:string};operations.put(id,{id,hash,resultId:value.id});return value;});
 }
 function candidate(id:string){const r=drafts.get(id);if(!r)throw Error('HARNESS_CANDIDATE_NOT_FOUND');return decode<HarnessCandidate>(r);}
 function projectLocation(operationId?:string){if(!options.rootDir)throw Error('COMPOSER_WORKSPACE_UNAVAILABLE');return {defaultPath:join(options.rootDir,operationId??'default'),canPickDirectory:!!options.canPickDirectory};}
 function publicProject(record:ProjectRecord):HarnessProject{const {root,...value}=record;return {...value,...(options.rootDir?{workspacePath:root?.path??join(options.rootDir,record.id),workspaceMode:record.workspaceMode??'default'}:{})};}
 function workspaceRoot(projectId:string|null):WorkspaceRoot{
  if(!options.rootDir)throw Error('COMPOSER_WORKSPACE_UNAVAILABLE');
  return store.transaction(()=>{
   if(projectId){projectExists(projectId);const record=decode<ProjectRecord>(projects.get(projectId)!);if(record.root){checkWorkspace(record.root);return record.root;}const root=bindWorkspace(join(options.rootDir!,projectId),true);projects.put(projectId,encode({...record,root,workspaceMode:'default'}));return root;}
   const previous=roots.get('local');if(previous){const root=decode<WorkspaceRoot>(previous);checkWorkspace(root);return root;}
   const root=bindWorkspace(projectLocation().defaultPath,true);roots.put('local',{id:'local',encrypted:seal(JSON.stringify(root),key,'local')});return root;
  });
 }
 return {
  conversation,candidate,projectLocation,workspaceRoot,
  bindWorkItem(conversationId:string,itemId:string){const c=conversation(conversationId);if(c.workItemId&&c.workItemId!==itemId)throw Error('WORK_ASSIGNMENT_CHANGED');const next={...c,workItemId:itemId};chats.put(c.id,encode(next));return next;},
  outputReferences(sessionId:string){return drafts.all().map(r=>decode<HarnessCandidate>(r)).filter(d=>d.sessionId===sessionId).map(d=>({id:d.id,title:d.title,hash:fingerprint({title:d.title,content:d.content})}));},
  diagnosticWorkspaces(){return [{id:'local',name:'当前独砺本机空间',kind:'local' as const},...projects.all().map(r=>{const p=decode<HarnessProject>(r);return {id:p.id,name:p.name,kind:'project' as const};})];},
  diagnosticIdentity(id:string){if(id==='local')return 'local';projectExists(id);return {id,version:projects.get(id)?.encrypted};},
  diagnosticScope(id:string){if(id!=='local')projectExists(id);const selected=chats.all().map(r=>decode<HarnessConversation>(r)).filter(c=>id==='local'||c.projectId===id);return {identity:{project:id==='local'?'local':projects.get(id)?.encrypted,conversations:selected.map(c=>[c.id,c.revision])},conversationIds:selected.map(c=>c.id)};},
  snapshot(){return {projects:projects.all().map(r=>publicProject(decode<ProjectRecord>(r))).sort((a,b)=>b.updatedAt.localeCompare(a.updatedAt)),conversations:chats.all().map(r=>decode<HarnessConversation>(r)).sort((a,b)=>b.updatedAt.localeCompare(a.updatedAt)),candidates:drafts.all().map(r=>{const {content,...v}=decode<HarnessCandidate>(r);return v;}),extensions:[{id:'candidate-markdown-v1',version:'1.0.0',name:'候选文稿',source:'独砺随包内置',license:'UNLICENSED',tools:['draft_create'],permissions:['仅新增本机候选文稿'],sha256:fingerprint(runtimeTools(false,true).find(t=>t.name==='draft_create')),installed:true}]};},
  createProject(raw:unknown){const v=harnessProjectSchema.parse(raw);return once('project',v.operationId,v,()=>{const now=new Date().toISOString(),root=options.rootDir?bindWorkspace(v.workspace?.mode==='custom'?v.workspace.path:projectLocation(v.operationId).defaultPath,v.workspace?.mode!=='custom'):undefined,p:ProjectRecord={id:randomUUID(),name:v.name,createdAt:now,updatedAt:now,...(root?{root,workspaceMode:v.workspace?.mode??'default'}:{})};projects.put(p.id,encode(p));return publicProject(p);},id=>publicProject(decode<ProjectRecord>(projects.get(id)!)),v.workspace?.mode==='custom'?options.authorizeCustomWorkspace:undefined);},
  renameProject(id:string,name:string){const p=projects.get(id);if(!p)throw Error('HARNESS_PROJECT_NOT_FOUND');const parsed=harnessProjectSchema.shape.name.parse(name),v={...decode<ProjectRecord>(p),name:parsed,updatedAt:new Date().toISOString()};projects.put(id,encode(v));return publicProject(v);},
  createConversation(raw:unknown){const v=harnessConversationSchema.parse(raw);projectExists(v.projectId);return once('conversation',v.operationId,v,()=>{const now=new Date().toISOString(),c:HarnessConversation={id:randomUUID(),title:v.title,projectId:v.projectId,mode:v.mode,learningTopic:options.learningTopic?.(v.studyQuestion,v.classroomId),...(v.presetId?{presetChoice:v.presetId}:{}),...(v.classroomId?{classroomId:v.classroomId}:{}),engine:engineOf(v),revision:1,archived:false,createdAt:now,updatedAt:now};chats.put(c.id,encode(c));return c;},conversation);},
  updateConversation(id:string,raw:unknown){const v=harnessConversationUpdateSchema.parse(raw);return store.transaction(()=>{const c=conversation(id);if(engineOf(c)!=='dsh')throw Error('HARNESS_RETIRED');if(c.revision!==v.revision)throw Error('HARNESS_CONVERSATION_CHANGED');if(v.projectId!==undefined)projectExists(v.projectId);if(v.presetId&&c.preset&&v.presetId!==c.preset.id)throw Error('PRESET_LOCKED');const {presetId,...changes}=v;const next={...c,...changes,...(presetId?{presetChoice:presetId}:{}),revision:c.revision+1,updatedAt:new Date().toISOString()};chats.put(id,encode(next));return next;});},
  assertReady(id:string,mode:string,revision?:number,engine:HarnessEngine='dsh'){const c=conversation(id);if(c.archived)throw Error('HARNESS_CONVERSATION_ARCHIVED');if(c.mode!==mode)throw Error('HARNESS_CONVERSATION_MODE');if(engineOf(c)!==engine)throw Error('HARNESS_CONVERSATION_ENGINE');if(revision!==undefined&&c.revision!==revision)throw Error('HARNESS_CONVERSATION_CHANGED');return c;},
  touch(id:string,preset?:PresetSnapshot){const c=conversation(id),next={...c,...(preset?{preset,presetChoice:preset.id}:{}),revision:c.revision+1,updatedAt:new Date().toISOString()};chats.put(id,encode(next));return next;},
  saveCandidate(sessionId:string,conversationId:string|undefined,callId:string,raw:unknown){const v=harnessDraftSchema.parse(raw);return once('candidate:'+sessionId,callId,v,()=>{const d:HarnessCandidate={id:randomUUID(),sessionId,conversationId,title:v.title,content:v.content,status:'candidate',extensionId:'candidate-markdown-v1',createdAt:new Date().toISOString()};drafts.put(d.id,encode(d));return d;},candidate);},
 };
}
