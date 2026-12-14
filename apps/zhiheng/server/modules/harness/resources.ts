import type { harnessWorkspace } from './workspace';
import type { workflowsService } from '../workflows';
import type { registerLocalHub } from '../assets/local-routes';
import type { ComposerPage, ComposerReference, ResourceSnapshot } from '../../../shared/composer';
import { listWorkspaceFiles, readWorkspaceFile } from './files';
import { fingerprint } from './protocol';

export const composerMessages:Record<string,string> = {
  COMPOSER_WORKSPACE_PATH_INVALID:'请输入有效的磁盘绝对路径。',
  COMPOSER_WORKSPACE_UNAVAILABLE:'工作区文件夹无法打开，请检查路径和访问权限。',
  COMPOSER_WORKSPACE_CHANGED:'工作区目录已被移动或替换，请重新创建项目并选择目录。',
  COMPOSER_FILE_PATH_INVALID:'请选择当前工作区内的文件。',
  COMPOSER_FILE_LINK_REJECTED:'此路径经过链接目录，请在项目中选择实际文件夹。',
  COMPOSER_FILE_TYPE_UNSUPPORTED:'当前对话可以引用文本文件，请选择文字资料或源码。',
  COMPOSER_FILE_UNREADABLE:'文件无法安全读取，请检查文件位置和访问权限。',
  COMPOSER_FILE_TOO_LARGE:'文件超过本机单次传输容量 64 MiB，请选择较小的资料。',
  COMPOSER_FILE_CHANGED:'文件在读取时发生变化，请重新选择并预览。',
  COMPOSER_FILE_ENCODING:'文件需使用UTF-8文字编码，请转换后重新选择。',
  COMPOSER_ASSET_TEXT_UNAVAILABLE:'这份资产还没有可引用的文字预览，请先在资产中心完成文字处理。',
  COMPOSER_RESOURCE_UNAVAILABLE:'所选资源暂时不可用，请重新选择。',
  COMPOSER_RESOURCE_CHANGED:'所选资源或项目已变化，请重新准备本轮会话。',
  COMPOSER_RESOURCE_DUPLICATE:'同一资源只需选择一次。',
  COMPOSER_RESOURCE_CONTEXT_LIMIT:'所选资料超过当前执行器的消息容量，请减少资料后重试。',
  COMPOSER_DIRECTORY_PICKER_BUSY:'文件夹选择器已打开，请完成本次选择。',
  COMPOSER_DESKTOP_PICKER_REQUIRED:'请在桌面应用中选文件夹，或填写本机绝对路径。',
};

export function composerResourceService(ports:{
  workspace:ReturnType<typeof harnessWorkspace>;
  workflows():Pick<ReturnType<typeof workflowsService>,'definition'|'listDefinitions'>;
  assets():ReturnType<typeof registerLocalHub>;
}) {
  async function read(reference:ComposerReference,projectId:string|null):Promise<ResourceSnapshot>{
    let title:string,version:string,sourceDigest:string,body:string,excerpt=false;
    if(reference.kind==='file'){
      if(reference.projectId!==projectId)throw Error('COMPOSER_RESOURCE_CHANGED');
      const root=ports.workspace.workspaceRoot(projectId),file=await readWorkspaceFile(root,reference.path);
      title=reference.path;version='工作区文件';body=file.content;sourceDigest=fingerprint({digest:file.digest,root});
    }else if(reference.kind==='workflow'){
      const definition=ports.workflows().definition(reference.id);
      if(definition.revision!==reference.revision)throw Error('COMPOSER_RESOURCE_CHANGED');
      title=definition.title;version='工作流 v'+definition.revision;
      body=JSON.stringify({title:definition.title,goal:definition.goal,sourceText:definition.sourceText,mode:definition.mode,
        nodes:definition.nodes,edges:definition.edges},null,2);sourceDigest=fingerprint(definition);
    }else{
      const selected=await ports.assets().readAsset(reference.assetId,reference.versionId);
      title=selected.title;version=selected.version+(selected.excerpt?' · 已有文字预览':'');
      body=selected.content;excerpt=selected.excerpt;sourceDigest=fingerprint({sha256:selected.sourceDigest,body});
    }
    const content=body;
    return {reference,key:fingerprint(reference),title,version,digest:fingerprint({reference,title,sourceDigest}),
      content,originalChars:body.length,sentChars:content.length,truncated:excerpt};
  }
  return {
    async list(input:{kind:'workflow'|'asset'|'file';projectId:string|null;query:string;directory:string;offset:number}):Promise<ComposerPage>{
      if(input.kind==='asset')return ports.assets().listAssets(input.query,input.offset);
      if(input.kind==='file')return listWorkspaceFiles(ports.workspace.workspaceRoot(input.projectId),input.projectId,input.directory,input.query,input.offset);
      const definitions=ports.workflows().listDefinitions().filter(item=>[item.title,item.goal].join(' ').toLowerCase().includes(input.query.toLowerCase()));
      return {kind:'workflow',next:definitions.length>input.offset+40?input.offset+40:null,
        notice:'引用流程定义，发送前查看目标与步骤。执行流程可从工作流页面启动。',
        items:definitions.slice(input.offset,input.offset+40).map(item=>({key:'workflow:'+item.id,title:item.title,
          description:'v'+item.revision+' · '+item.nodes.length+'个步骤 · '+item.goal,
          reference:{kind:'workflow',id:item.id,revision:item.revision}}))};
    },
    async resolve(references:ComposerReference[],projectId:string|null){
      if(new Set(references.map(reference=>fingerprint(reference))).size!==references.length)throw Error('COMPOSER_RESOURCE_DUPLICATE');
      return Promise.all(references.map(reference=>read(reference,projectId)));
    },
    async check(snapshots:ResourceSnapshot[],projectId:string|null){
      for(const snapshot of snapshots){
        const current=await read(snapshot.reference,projectId);
        if(current.digest!==snapshot.digest||current.content!==snapshot.content)throw Error('COMPOSER_RESOURCE_CHANGED');
      }
    },
  };
}
