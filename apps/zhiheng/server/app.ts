import { preparePrivateLibrary } from './modules/native-knowledge-library';
import {homedir} from 'node:os';
import {createDliService, registerDliRoutes} from './modules/dli';
import {registerNativeKnowledge, type LaunchPrivateRuntime} from './modules/native-knowledge';
import {privateKnowledgeModels} from './modules/native-knowledge-models';
import {pathToFileURL} from 'node:url';
import {registerPublishedLibrary} from './modules/published-library';
import {registerKnowledgeWorkspaces} from './modules/knowledge-workspaces';
import {createPlanSession, type PlanPorts} from './modules/chatgpt-plan/session';
import {registerPlanRoutes} from './modules/chatgpt-plan/routes';
import {planIssues} from '../shared/chatgpt-plan';
import {registerWikiRoutes,wikiMessages} from './modules/wiki';
import {wikiLayaPaths} from './modules/wiki/laya';
import {registerClassroomRoutes} from './modules/classroom';
import {registerCaseSimAndFriendsRoutes} from './modules/case-sim';
import {agentPresetLibrary} from './modules/harness/presets';
import {presetIdSchema} from '../shared/agent-presets';
import {harnessTransportBytes} from '../shared/harness-transport';
import {codeWorkspaceService,codeMessages} from './modules/code-workspace';
import {codeComponentManager} from './modules/code-workspace/component';
import {originalWritebackService,writebackMessages} from './modules/original-writeback';
import {nativeFileFactory} from './modules/original-writeback/native';
import {repairWorkspaceService,repairMessages} from './modules/repair-workspace';
import {feedbackService,feedbackMessages} from './modules/feedback';
import {founderService,founderMessages} from './modules/founder';
import type {ManagedGrant,ManagementActor} from '../shared/founder';
import {learningBridgeService,learningBridgeMessages} from './modules/learning-bridge';
import {learningMemory} from './modules/neurons/learning';
import {neuronDirectory,neuronStore} from './modules/neurons/store';
import {localBookShelf} from './modules/assets/book-shelf';
import {guidebooksService} from './modules/guidebooks';
import {productAssistant} from './modules/product-assistant';
import {defaultEyeComfort,type EyeComfort} from '../shared/eye-comfort';
import {registerLocalHub} from "./modules/assets/local-routes.js";
import { mountAssetProxy } from "./modules/assets/proxy.js";
import Fastify from "fastify";
import fastifyStatic from "@fastify/static";
import { existsSync,readFileSync } from "node:fs";
import { resolve, dirname } from "node:path";
import { timingSafeEqual,createHash } from "node:crypto";
import { z } from "zod";
import { createStore } from "./storage.js";
import { publicQuestions, getQuestion } from "./modules/catalog/index.js";
import { questionService } from "./modules/questions/index.js";
import { learningService } from "./modules/learning/index.js";
import { knowledgeService } from "./modules/knowledge/index.js";
import { gatewayService,type StoredProvider } from "./modules/model-gateway/index.js";
import { backupService } from "./modules/backup/index.js";
import { accountService, AccountError } from "./modules/account/index.js";
import { accountConnection, ConnectionError } from './modules/account/connection.js';
import { cloudProfileService, CloudProfileError } from './modules/account/cloud-profile.js';
import { cloudPlanService } from './modules/account/cloud-plan.js';
import { cloudReadingService } from './modules/account/cloud-reading.js';
import { cloudHistoryService } from './modules/account/cloud-history.js';
import { accountExamsService } from './modules/account/account-exams.js';
import { noteSync } from './modules/account/note-sync.js';
import { cloudGovernance } from './modules/account/cloud-governance.js';
import { cloudFeedbackClient } from './modules/account/cloud-feedback.js';
import { cloudNotifications } from './modules/account/notifications.js';
import { continuousSync } from './modules/account/continuous-sync.js';
import { studyHubService } from './modules/study-hub/index.js';
import { p2Service } from './modules/p2/index.js';
import { contentCollectionService, collectionMessages } from './modules/p2/content-collections';
import { contentSourceService, contentSourceMessages } from './modules/p2/content-sources';
import { signedCollectionService } from './modules/p2/signed-collections';
import { contentIssuerService, issuerMessages } from './modules/p2/content-issuer';
import {issuerRecoveryService,issuerRecoveryMessages} from './modules/p2/issuer-recovery';
import {issuerRecoveryFileLimit} from '../shared/issuer-recovery';
import { contentUpdateService, updateMessages } from './modules/p2/content-updates';
import { cpaLearningService } from './modules/cpa-learning';
import {createRetrieval} from './modules/retrieval';
import {aiTutorService} from './modules/ai-tutor';
import {teacherService,teacherMessages} from './modules/ai-tutor/teachers';
import {retrievalQuerySchema} from '../shared/ai-contracts';
import type {safePost,safeGet} from './modules/model-gateway/security';
import {modelSupplierService,supplierMessages} from './modules/model-gateway/suppliers';
import {localToolService, localToolMessages} from './modules/local-tools';
import {localReadSources, type ReadSourcePort} from './modules/local-tools/sources';
import {harnessService,harnessMessages} from './modules/harness';
import {nativeToolService,nativeToolMessages} from './modules/harness/native-tools';
import {extensionService,extensionMessages} from './modules/extensions';
import {composerResourceService,composerMessages} from './modules/harness/resources';
import {harnessComponentManager} from './modules/harness/component';
import {harnessHeartbeatSchema} from '../shared/harness';
import {developerBridge,bridgeMessages} from './modules/developer-bridge';
import {bridgeSource} from './modules/developer-bridge/source';
import {sourceCandidateService,sourceCandidateMessages} from './modules/source-candidates';
import {repairDeliveryService,deliveryMessages} from './modules/repair-delivery';
import {deliveryEvidenceProvider} from './modules/repair-delivery/evidence';
import {deliveryProjectionSource} from './modules/repair-delivery/projection';
import {workforceService,workforceMessages} from './modules/workforce';
import {workflowsService,workflowMessages} from './modules/workflows';
import {workflowPlanningService,planningMessages} from './modules/workflows/planning';
import {sourceObservationService,observationMessages} from './modules/source-observation';
import {automationRulesService,automationMessages} from './modules/automation-rules';
import {contentWorkshopService,workshopMessages} from './modules/content-workshop';
import { workshopLearningPackService, workshopLearningPackMessages } from './modules/content-workshop/learning-pack';
import {reviewCenterService,reviewMessages} from './modules/review-center';
import {buildReviewProjection} from './modules/review-center/projection';
import {releaseInformation} from '../shared/release';
import {programUpdateService,programUpdateMessages,type ProgramUpdatePorts} from './modules/program-update';
declare module 'fastify' {
  interface FastifyInstance {
    nativeProtectedSession:()=>{cookie:string;csrf:string;userId:string}|undefined;
    nativeAccountOrigin:string;
  }
}

export async function createApp(options: {
  chatGptPlan?: PlanPorts;
  dliExecutablePath?: string;
  codeExecution?:{componentDir:string;supervisorPath:string;processAdapterPath:string;exclusiveDesktopOwner:boolean};
  originalWriteback?:{exclusiveDesktopOwner:true;helperPath:string;helperHash:string;backupDir:string;denyRoots:string[];available:()=>boolean;keyPersistent:()=>boolean;pickFile:()=>Promise<string|null>};
  dataPath: string;
  vaultKey: Buffer;
  port: number;
  staticDir?: string;
  desktopToken?: string;
  taskRuntime?: {workerPath:string;processScript:string};
  accountBaseUrl?: string;
  accountTransport?: typeof fetch;
  textbookRoot?: string;
  personalKnowledgeDir?:string;
  privateRuntimeLauncher?:string;
  privateRuntimeDirectory?:string;
  privateRuntime?: LaunchPrivateRuntime;
  corpusRoot?: string;
  embeddingModelDir?:string;
  embeddingRuntimeDir?:string;
  personalEmbeddingDir?: string;
  retrievalIndexDir?:string;
  gatewayTransport?:typeof safePost;
  supplierModelTransport?:typeof safeGet;
  localReadSource?:ReadSourcePort;
  wikiLayaScript?:string;
  classroomPythonPath?:string;classroomLauncherPath?:string;
  harnessComponentDir?:string;
  harnessSupervisorPath?:string;
  bridgeClientPath?:string;
  runtimeInfo?:{version:string;packaged:boolean};
  programUpdates?:ProgramUpdatePorts;
  projectWorkspace?:{defaultRoot?:string;pickDirectory?:()=>Promise<string|null>};
}) {
  const store = createStore(options.dataPath);
  const appVersion = options.runtimeInfo?.version ?? '0.76.0';
  const programUpdates=programUpdateService(appVersion,options.desktopToken?options.programUpdates:undefined,()=>founder.authorize('安装程序更新'));
  const questions = questionService(store.scope("questions.attempts"));
  const learning = learningService(
    store.scope("learning.profiles"),
    store.scope("learning.tasks"),
    { state: store.scope('learning.plan_revision'), transaction: store.transaction },
  );
  const knowledge = knowledgeService(store.scope("knowledge.notes"), {
    transaction: store.transaction,
    operations: store.scope('knowledge.operations'),
    tombstones: store.scope('knowledge.tombstones'),
    journal: store.scope('knowledge.events'),
  });
  const contentSources = contentSourceService(store, () => founder.authorize('登记内容来源'));
  const p2=p2Service(store,learning,contentSources);
  const contentCollections = contentCollectionService(store, p2);
  const signedCollections = signedCollectionService(store, contentSources, contentCollections);
  const contentUpdates = contentUpdateService(store, contentSources, signedCollections, p2);
  const core=cpaLearningService(store,{...learning,setup:()=>p2.snapshot().setup},{textbookRoot:options.textbookRoot,corpusRoot:options.corpusRoot,backgroundExpiry:true});
  const studyHub=studyHubService(store,{profile:learning.profile,tasks:learning.tasks,attempts:questions.all,addTask:learning.addTask,learningSetup:()=>p2.snapshot().setup});
  const connection = accountConnection(store, options.accountBaseUrl, process.env.DULI_ACCOUNT_ORIGIN,
    options.runtimeInfo?.packaged ? 'https://api.duli-ai.cn' : undefined);
  const accountOrigin=connection.snapshot().activeOrigin;
  const account = accountService(store, knowledge, accountOrigin, options.desktopToken ? 'desktop' : 'web', {connection, transport: options.accountTransport});
  const cloudProfile = cloudProfileService(store, account, { snapshot: p2.accountSnapshot, adopt: p2.adoptAccountProfile });
  const cloudPlan = cloudPlanService(store, account, learning);
  const cloudReading = cloudReadingService(store, account, core);
  const cloudHistory = cloudHistoryService(store, account, core, questions);
  const accountExams = accountExamsService(store, account, core);
  const noteSyncing = noteSync(store, account, knowledge, true);
  const governance = cloudGovernance(account);
  const notifications = cloudNotifications(account);
  const syncing = continuousSync(store, account, { profile: cloudProfile, plan: cloudPlan, reading: cloudReading, history: cloudHistory }, { background: true });
  const inheritedProviders=store.scope<StoredProvider>('model_gateway.providers'),p3Providers=store.scope<StoredProvider>('ai.private.providers');
  const providerRepository={all:()=>[...new Map([...inheritedProviders.all(),...p3Providers.all()].map(p=>[p.id,p])).values()],get:(id:string)=>p3Providers.get(id)??inheritedProviders.get(id),put:(id:string,value:StoredProvider)=>p3Providers.put(id,value),remove:(id:string)=>{p3Providers.remove(id);inheritedProviders.remove(id);}};
  const chatGptPlan = createPlanSession(options.desktopToken ? options.chatGptPlan : undefined);
  const gateway = gatewayService(
    providerRepository,
    store.scope("model_gateway.runs"),
    options.vaultKey,
    store,
    {transport:options.gatewayTransport, plan:chatGptPlan},
  );
  const modelSuppliers=modelSupplierService(store,providerRepository,options.vaultKey,gateway,{transport:options.supplierModelTransport});
  const teachers=teacherService(store,options.vaultKey,id=>gateway.list().some(provider=>provider.id===id));
  const makeRetrieval=()=>{const corpusRoot=core.sourceLocation().corpusRoot??resolve(process.env.DULI_WORKSPACE_ROOT??process.cwd(),'data/private/cpa-2026');return createRetrieval({corpusRoot,modelDir:options.embeddingModelDir??resolve(process.env.DULI_WORKSPACE_ROOT??process.cwd(),'assets/models/bge-small-zh-v1.5'),indexDir:options.retrievalIndexDir??resolve(corpusRoot,'p3-index'),runtimeDir:options.embeddingRuntimeDir,catalog:core.snapshot().catalog,validateBook:id=>{core.library.path(id);}});};
  let retrieval=makeRetrieval();
  const ai=aiTutorService(store,options.vaultKey,{gateway,resolveTeacher:teachers.binding,retrieval:()=>retrieval,profileContext:()=>core.agentContext(),sourceBinding:()=>core.sourceBinding(),verifySourceSync:evidence=>{if(!evidence.length)return;for(const id of new Set(evidence.map(e=>e.bookId))){const path=core.library.path(id),expected=evidence.find(e=>e.bookId===id)!.sourceSha256;if(createHash('sha256').update(readFileSync(path)).digest('hex')!==expected)throw Error('KNOWLEDGE_SOURCE_CHANGED');}const corpus=resolve(core.sourceLocation().corpusRoot??resolve(process.env.DULI_WORKSPACE_ROOT??process.cwd(),'data/private/cpa-2026'),'knowledge-records.jsonl');const actual=createHash('sha256').update(readFileSync(corpus)).digest('hex');if(actual!==retrieval.status().corpusSha256)throw Error('KNOWLEDGE_SOURCE_CHANGED');},previewPlan:core.previewPlan,saveNote:knowledge.save});
  const buildController=new AbortController();
  const localSources=options.localReadSource??localReadSources({catalog:()=>core.sourceCatalog,location:()=>core.sourceLocation(),pdfPath:id=>core.library.path(id),retrieval:()=>retrieval});
  let founder!:ReturnType<typeof founderService>;
  const extensions = extensionService(store, options.vaultKey, { version: appVersion,
    desktop: !!options.desktopToken, authorize: () => founder.authorize('管理个人扩展') });
  const readTools=localToolService(store,options.vaultKey,{
    source:localSources,authorizeGrant:target=>founder.authorize('签发资料授权',target),
    sessionId:gateway.sessionId,sessionActive:gateway.sessionActive,targetYear:()=>learning.profile().targetYear,
  });
  const dli = createDliService({
    readTools, dataDir: dirname(resolve(options.dataPath)), executablePath: options.desktopToken ? options.dliExecutablePath : undefined,
    ragEmbedding: options.desktopToken && options.embeddingModelDir ? {modelDir:options.embeddingModelDir,runtimeDir:options.embeddingRuntimeDir} : undefined,
  });
  let workforce!:ReturnType<typeof workforceService>;
  let workflows!:ReturnType<typeof workflowsService>;
  let localAssets!:ReturnType<typeof registerLocalHub>;
  let composerResources!:ReturnType<typeof composerResourceService>;
  const agentMemory=neuronDirectory(options.dataPath);
  const presetDir=agentMemory ? resolve(dirname(agentMemory),agentMemory.endsWith('neurons')?'.duli':'','presets') : null;
  const presets=agentPresetLibrary(presetDir);
  const memory=learningMemory(options.dataPath,store,options.vaultKey);
  const duliTools=nativeToolService(store,options.vaultKey,{
    memory,
    workflows:()=>workflows,
    study:studyHub.snapshot,
    searchTextbook:q=>retrieval.search(q),
    learning:()=>{const snapshot=core.snapshot();return {year:snapshot.year,statistics:snapshot.statistics};},
    coreSnapshot:()=>core.snapshot(),
    assets:()=>localAssets,
    knowledge,
    tasks:learning,
  });
  let classroom:ReturnType<typeof registerClassroomRoutes>|undefined;
  const harness=harnessService(store,options.vaultKey,{memory,
    learningTopic:(ref,lessonId)=>{
      if(lessonId)return classroom?.memoryTopic(lessonId);
      if(!ref)return undefined;
      const coreState=core.snapshot();
      const question=ref.attemptId?coreState.attempts.find(a=>a.id===ref.attemptId)?.question:coreState.questions.find(q=>q.id===ref.id&&q.version===ref.version);
      if(!question||question.id!==ref.id||question.version!==ref.version)return undefined;
      const book=coreState.catalog.books.find(b=>b.subject===question.unit);
      return book?{subject:book.subject,chapter:book.chapters.find(c=>c.id===question.chapterId)?.title}:undefined;
    },presets,appVersion,extensions,nativeTools:duliTools,
    resources:{resolve:(refs,project)=>composerResources.resolve(refs,project),check:(snapshots,project)=>composerResources.check(snapshots,project)},
    workspaceRootDir:options.projectWorkspace?.defaultRoot,canPickWorkspaceDirectory:!!options.projectWorkspace?.pickDirectory,
    authorizeCustomWorkspace:()=>founder.authorize('连接项目工作区'),
    authorizeExtension:target=>founder.authorize('启用会话候选工具',target),gateway,readTools,dataDir:dirname(resolve(options.dataPath)),assignment:{validate:(input,phase,id)=>workforce.validate(input,phase,id),admit:(input,id)=>workforce.admit(input,id)},
    component:harnessComponentManager(options.harnessComponentDir??resolve(process.env.DULI_WORKSPACE_ROOT??process.cwd(),'apps/zhiheng/harness-component'),options.harnessSupervisorPath??resolve(process.env.DULI_WORKSPACE_ROOT??process.cwd(),'apps/zhiheng/.desktop/harness-host/supervisor.cjs'),dirname(resolve(options.dataPath)),target=>founder.authorize('安装DSH组件',target))});
  workforce=workforceService(store,options.vaultKey,{authorizeEnable:target=>founder.authorize('启用或扩展Agent',target),gateway,harness,workflow:{validate:w=>workflows.validateItem(w),context:w=>workflows.context(w),prepared:(w,p)=>workflows.prepared(w,p)}});
  workflows=workflowsService(store,options.vaultKey,{workforce,harness,gateway});
  composerResources=composerResourceService({workspace:harness.workspace,workflows:()=>workflows,assets:()=>localAssets});
  const workflowPlanner=workflowPlanningService(store,options.vaultKey,{gateway,workforce});
  let automation!:ReturnType<typeof automationRulesService>;
  const sourceObserver=sourceObservationService(store,options.vaultKey,{authorizeEnable:target=>founder.authorize('启用来源观察',target),knowledge,workflows,agentName:id=>{try{return workforce.agent(id).name;}catch{return '原执行人不可用';}},onNewEventInTransaction:snapshot=>automation.ingestInTransaction(snapshot)});
  automation=automationRulesService(store,options.vaultKey,{authorizeEnable:target=>founder.authorize('启用观察规则',target),sources:sourceObserver.listSources,snapshots:sourceObserver.ruleSnapshots,event:sourceObserver.ruleEvent,reviewEvent:sourceObserver.reviewEvent});
  const contentWorkshop=contentWorkshopService(store,options.vaultKey,{sources:sourceObserver,automation,workflows,textbooks:localSources});
  const workshopLearningPacks=workshopLearningPackService(store,{workshop:contentWorkshop,learning:p2});
  const contentIssuers = contentIssuerService(store, options.vaultKey, { sources: contentSources, learning: p2,
    collections: contentCollections, signed: signedCollections, updates: contentUpdates, workshop: contentWorkshop,
    authorize: () => founder.authorize('管理本机签发身份与签名') });
  const issuerRecovery=issuerRecoveryService(store,options.vaultKey,{issuers:contentIssuers,sources:contentSources,learning:p2,
    authorize:()=>founder.authorize('备份、交接与恢复签发档案')});
  const learningBridge=learningBridgeService(store,options.vaultKey,{workflows,workshop:contentWorkshop,sources:sourceObserver,knowledge,learning});
  const reviewCenter=reviewCenterService(store,options.vaultKey,{project:()=>buildReviewProjection({workflows,workforce,harness,sources:sourceObserver,rules:automation,content:contentWorkshop,planning:workflowPlanner,gateway}),perform:(action,target,executionId)=>{
    if(action==='cancel-workflow'&&target.kind==='workflow')return workflows.cancel(target.runId);
    if(action==='stop-execution'&&(target.kind==='execution'||target.kind==='work-item')&&executionId)return harness.stop(executionId);
    if(action==='disable-rule'&&target.kind==='rule')return automation.disable(target.ruleId,{revision:target.revision});
    if(action==='pause-source'&&target.kind==='source'&&target.revision)return sourceObserver.mode(target.sourceId,{revision:target.revision,mode:'off'});
    if(action==='cancel-plan'&&target.kind==='planner')return workflowPlanner.cancel(target.planId);
    throw Error('REVIEW_ACTION_UNAVAILABLE');
  }});
  const backups = backupService({
    questions,
    learning,
    knowledge,
    studyHub,
    p2,
    core,
    transaction: store.transaction,
  });
  let bridge!:ReturnType<typeof developerBridge>;
  const feedback=feedbackService(store,options.vaultKey,{authorizeDecision:target=>founder.authorize('确认反馈提案或验证记录',target),checkBinding:binding=>bridge.validateProposal(binding),checkBindingSync:binding=>bridge.validateProposalSync(binding)});
  const repairs=repairWorkspaceService(store,options.vaultKey,{dataDir:resolve(dirname(resolve(options.dataPath)),'repair-workspaces'),sessionId:gateway.sessionId,sessionActive:gateway.sessionActive,proposal:id=>feedback.executionProposal(id),ticket:id=>feedback.detail(id).ticket,authorize:target=>founder.authorize('JSON工作副本授权操作',target)});
  const codeConfig=options.codeExecution,codeOwned=()=>!!options.desktopToken&&process.platform==='win32'&&codeConfig?.exclusiveDesktopOwner===true;
  const codeSupervisor=codeConfig?.supervisorPath??resolve(process.env.DULI_WORKSPACE_ROOT??process.cwd(),'apps/zhiheng/.desktop/code-host/supervisor.cjs');
  const codeComponents=codeComponentManager(codeConfig?.componentDir??resolve(process.env.DULI_WORKSPACE_ROOT??process.cwd(),'apps/zhiheng/code-component'),codeSupervisor,dirname(resolve(options.dataPath)),()=>{if(!codeOwned())throw Error('CODE_DESKTOP_REQUIRED');founder.authorize('准备源码运行组件');});
  const codeWorkspaces=codeWorkspaceService(store,options.vaultKey,{dataDir:resolve(dirname(resolve(options.dataPath)),'code-workspaces'),receiptRoot:resolve(dirname(resolve(options.dataPath)),'code-receipts'),supervisorPath:codeSupervisor,processAdapterPath:codeConfig?.processAdapterPath??resolve(process.env.DULI_WORKSPACE_ROOT??process.cwd(),'apps/zhiheng/.desktop/scheduler-security/windows-process.exe'),sessionId:gateway.sessionId,executorOwned:codeOwned,component:codeComponents,proposal:id=>feedback.executionProposal(id),ticket:id=>feedback.detail(id).ticket,authorize:()=>founder.authorize('源码合同批准、执行与回退')});
  const sourceCandidates=sourceCandidateService(store,options.vaultKey,{code:codeWorkspaces,feedback:{proposal:id=>feedback.executionProposal(id),verify:feedback.verify},validateBinding:binding=>bridge.validateSourceBinding(binding),authorize:()=>founder.authorize('采用与人工核验Agent源码候选')});
  const deliveryEvidence=deliveryEvidenceProvider({feedback,code:codeWorkspaces,repairs,sources:sourceCandidates});
  const repairDeliveries=repairDeliveryService(store,options.vaultKey,{...deliveryEvidence,
    authorize:()=>founder.authorize('建立修复交付记录与记录采用'),
    runtime:{version:appVersion,packaged:!!options.desktopToken&&options.runtimeInfo?.packaged===true,
      edition:options.desktopToken?'desktop':'web',startedAt:new Date().toISOString()}});
  const cloudFeedback=cloudFeedbackClient(store,account,feedback,options.vaultKey,governance.headersFor,deliveryProjectionSource(feedback,repairDeliveries));
  const writebackConfig=options.originalWriteback;
  const originalWrites=originalWritebackService(store,options.vaultKey,{
    sessionId:gateway.sessionId,sessionActive:id=>writebackConfig?.exclusiveDesktopOwner===true&&id===gateway.sessionId,readerAvailable:()=>!!options.desktopToken&&writebackConfig?.exclusiveDesktopOwner===true&&process.platform==='win32',backupDir:writebackConfig?.backupDir??resolve(dirname(resolve(options.dataPath)),'writeback-backups'),
    available:()=>({available:!!options.desktopToken&&process.platform==='win32'&&!!writebackConfig&&writebackConfig.exclusiveDesktopOwner===true&&writebackConfig.available()&&/^[a-f0-9]{64}$/.test(writebackConfig.helperHash)&&existsSync(writebackConfig.helperPath),reason:'原件写回需要Windows桌面、随包原生助手及持久DPAPI密钥；普通Web只提供工作副本。'}),
    pickFile:()=>writebackConfig?.pickFile()??Promise.resolve(null),keyPersistent:()=>writebackConfig?.keyPersistent()??false,
    openFile:writebackConfig?nativeFileFactory({helperPath:writebackConfig.helperPath,expectedHash:writebackConfig.helperHash,denyRoots:writebackConfig.denyRoots}):async()=>{throw Error('WRITEBACK_UNAVAILABLE');},
    candidate:id=>repairs.writebackCandidate(id),authorize:()=>founder.authorize('核验原件写回与恢复权限')
  });
  bridge=developerBridge(store,options.vaultKey,{feedback,sourceCandidates:{capture:scope=>codeWorkspaces.captureSource(scope),submit:sourceCandidates.submit},authorizeGrant:target=>founder.authorize('签发诊断与所选源码授权',target),sessionId:gateway.sessionId,sessionActive:gateway.sessionActive,clientPath:options.bridgeClientPath??resolve(process.env.DULI_WORKSPACE_ROOT??process.cwd(),'apps/zhiheng/.desktop/developer-bridge/client.cjs'),command:process.execPath,electron:!!process.versions.electron,
    source:bridgeSource({version:appVersion,desktop:!!options.desktopToken,workspaces:()=>harness.workspace.diagnosticWorkspaces(),identity:id=>harness.workspace.diagnosticIdentity(id),scope:id=>harness.diagnosticMetadata(id),providers:()=>providerRepository.all().map(p=>({id:p.id,type:p.type,model:p.model,enabled:p.enabled&&p.supplierEnabled!==false,hasKey:!!p.encryptedKey,thinking:p.thinking,publicDns:p.publicDns,binding:createHash('sha256').update(JSON.stringify(p)).digest('hex')})),errors:()=>gateway.runs().map(r=>({providerId:r.providerId??'',error:r.error}))})});
  founder=founderService(store,options.vaultKey,{
    grants(){const grants:ManagedGrant[]=[],gaps:string[]=[];
      try{for(const g of readTools.managementGrants())grants.push({kind:'local-read',id:g.id,revision:g.revision,title:g.input.purpose,scope:g.scopes.map(s=>s.bookTitle+' '+s.fromPage+'–'+s.toPage+'页').join('；'),status:g.status,expiresAt:g.expiresAt,currentSession:g.currentSession});}catch{gaps.push('资料授权暂时无法完整读取，请在原模块核对。');}
      try{for(const g of bridge.state().grants)grants.push({kind:'diagnostics',id:g.id,revision:g.revision,title:g.clientName+' · '+g.purpose,scope:g.workspaceName+' / '+g.fields.join('、')+(g.feedback?' / 绑定反馈版本'+g.feedback.revision+'，可追加最多3份修复候选':'')+(g.source?' / 源码副本v'+g.source.revision+'，'+g.source.paths.length+'个文件，可追加3份源码候选':''),status:g.status,expiresAt:g.expiresAt,currentSession:g.currentSession});}catch{gaps.push('诊断授权暂时无法完整读取，请在原模块核对。');}
      return {grants,gaps};
    },revoke(kind,id,revision){if(kind==='local-read')readTools.revoke(id,revision);else {if(!options.desktopToken)throw Error('BRIDGE_DESKTOP_REQUIRED');bridge.revoke(id,revision);}}
  });
  const app = Fastify({
    logger: false,
    bodyLimit: 128 * 1024,
    forceCloseConnections: true,
  });

  const managementRequests=new WeakMap<object,{actor:ManagementActor;setCookie?:string}>();
  const neurons=neuronStore(options.dataPath,store,options.vaultKey,harness.neuronMemories,memory.records);
  const personalDir=neuronDirectory(options.dataPath);
  const knowledgeDir=options.personalKnowledgeDir??(personalDir?resolve(dirname(personalDir),'knowledge'):undefined);
  const shelf=localBookShelf(knowledgeDir,()=>core.sourceCatalog,()=>core.sourceLocation().root);
  const guideIndexes=new Map<string,ReturnType<typeof guidebooksService>>();
  app.addHook('onClose',async()=>{await Promise.all([...guideIndexes.values()].map(index=>index.dispose()));});
  const assistant=productAssistant(store,options.vaultKey,gateway,harness);
  function managementRequest(req:{headers:Record<string,string|string[]|undefined>}){let value=managementRequests.get(req);if(!value){const browser=founder.browser(typeof req.headers.cookie==='string'?req.headers.cookie:undefined);value={actor:{browser:browser.setCookie?'':browser.id,client:typeof req.headers['x-duli-management-client']==='string'?req.headers['x-duli-management-client']:'',token:typeof req.headers['x-duli-management-token']==='string'?req.headers['x-duli-management-token']:undefined},setCookie:browser.setCookie};managementRequests.set(req,value);}return value;}
  // Guard original APIs, not merely the management screen. Async grant commits recheck via service ports.
  function managementAction(method:string,path:string,body:any,params:any):string|undefined {
    if(method==='POST'&&['/api/learning/issuers/recovery/export','/api/learning/issuers/recovery/restore/preview','/api/learning/issuers/recovery/restore'].includes(path))return '备份、交接与恢复签发档案';
    if(method==='POST'&&['/api/release/update/prepare','/api/release/update/install'].includes(path))return '安装程序更新';
    if(method==='POST'&&path==='/api/harness/projects'&&body?.workspace?.mode==='custom')return '连接项目工作区';
    if (method === 'POST' && ['/api/extensions/import', '/api/extensions/:key/restore', '/api/extensions/:key/mcp/:serverId/probe'].includes(path)) return '管理个人扩展';
    if (method === 'PUT' && path === '/api/extensions/:key/enabled' && body?.enabled === true) return '启用个人扩展';
    if (method === 'POST' && ['/api/learning/issuers/create', '/api/learning/issuers/collections/sign',
      '/api/learning/issuers/withdrawals/sign', '/api/learning/issuers/updates/sign'].includes(path)) return '管理本机签发身份与签名';
    if (method === 'POST' && path === '/api/learning/sources/register') return '登记内容来源';
    if (method === 'PUT' && path === '/api/learning/sources/:fingerprint/active' && body?.active === true) return '启用内容来源';
    if(method==='POST'&&['/api/local-tools/grants','/api/developer-bridge/grants','/api/harness/component/install'].includes(path))return '授权及组件变更';
    if(method==='POST'&&path==='/api/workforce/agents'&&body?.enabled===true)return '启用Agent';
    if(method==='PUT'&&path==='/api/workforce/agents/:id'&&body?.enabled===true){const old=workforce.agent(params.id);if(!old.enabled||body.candidateExtension&&!old.candidateExtension)return '扩展Agent权限';}
    if(method==='POST'&&path==='/api/automation-rules/rules/:id/enable')return '启用观察规则';
    if(['POST','PUT','PATCH'].includes(method)&&['/api/source-observation/sources','/api/source-observation/sources/:id'].includes(path)&&body?.mode==='observe')return '启用来源观察';
    return undefined;
  }
  app.addHook('onRoute',route=>{const original=route.handler;route.handler=async function(req,reply){return founder.withActor(managementRequest(req).actor,async()=>{
    const action=managementAction(req.method,route.url,req.body,req.params);
    try{if(action)founder.authorize(action);const result=await original.call(this,req,reply);if(action&&!['/api/local-tools/grants','/api/developer-bridge/grants','/api/harness/component/install'].includes(route.url))founder.audit(action,'returned');return result;}
    catch(error){if(action)founder.audit(action,'denied');throw error;}
  });};});
  app.addHook("onRequest", async (req, reply) => {
    const address = app.server.address();
    const port =
      typeof address === "object" && address ? address.port : options.port;
    const allowedHosts = new Set([`127.0.0.1:${port}`, `localhost:${port}`]);
    const allowedOrigins = new Set([...allowedHosts].map((h) => `http://${h}`));
    if (options.desktopToken) {
      const supplied = req.headers["x-desktop-session"];
      if (
        typeof supplied !== "string" ||
        Buffer.byteLength(supplied) !==
          Buffer.byteLength(options.desktopToken) ||
        !timingSafeEqual(
          Buffer.from(supplied),
          Buffer.from(options.desktopToken),
        )
      )
        return reply
          .code(401)
          .send({
            error: "DESKTOP_SESSION_REQUIRED",
            message: "请从桌面应用访问。",
          });
    }
    if (!allowedHosts.has(req.headers.host ?? "")) {
      return reply
        .code(403)
        .send({ error: "HOST_BLOCKED", message: "此版本仅供本机访问。" });
    }
    if (
      !["GET", "HEAD", "OPTIONS"].includes(req.method) &&
      !allowedOrigins.has(req.headers.origin ?? "")
    ) {
      return reply.code(403).send({
        error: "ORIGIN_BLOCKED",
        message: "请求来源不匹配，请从本地工作区操作。",
      });
    }
    reply.header("X-Content-Type-Options", "nosniff");
    reply.header("Referrer-Policy", "no-referrer");
    reply.header("X-Frame-Options", "DENY");
    reply.header(
      "Content-Security-Policy",
      "default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data:; connect-src 'self'; frame-src 'self' http://127.0.0.1:*; frame-ancestors 'none'; base-uri 'none'; form-action 'self'",
    );
    if (req.url.startsWith("/api/")) reply.header("Cache-Control", "no-store");
  });
  app.setErrorHandler((error, req, reply) => {
    if((error as {code?:string}).code==='FST_ERR_CTP_BODY_TOO_LARGE'&&['/api/harness/previews','/api/assistant/ask','/api/ai/previews','/api/tutor'].includes(req.routeOptions.url??''))return reply.code(413).send({error:'HARNESS_CONTEXT_TOO_LARGE',message:harnessMessages.HARNESS_CONTEXT_TOO_LARGE,requestId:req.id});
    if((error as {code?:string}).code==='FST_ERR_CTP_BODY_TOO_LARGE')return reply.code(413).send({error:'FILE_TOO_LARGE',message:'本次文件超过该入口的大小上限，请选择较小文件。',requestId:req.id});
    if(error instanceof AccountError) return reply.code(error.status).send({error:error.code,message:error.message,requestId:req.id});
    if(error instanceof CloudProfileError) return reply.code(error.status).send({error:error.code,message:error.message,requestId:req.id});
    if(error instanceof ConnectionError) return reply.code(error.code==='ACCOUNT_CONNECTION_MANAGED'?403:409).send({error:error.code,message:error.code==='ACCOUNT_CONNECTION_MANAGED'?'账号服务地址由启动配置管理。':'连接配置已变化，请刷新后再保存。',requestId:req.id});
    const labels: Record<string, string> = {
      ASSISTANT_HISTORY_CHANGED:'助手记录已在另一窗口清空，请重新打开面板。',
      ASSISTANT_RUN_MISMATCH:'执行记录与原委派不匹配，请在 Harness 中核对。',
      NEURON_FORMAT:'文件中没有可读取的记忆，或字段不完整。请选择 MEMORY.md 或包含正文的记忆 JSON。',
      NEURON_DUPLICATE:'文件中有重复记忆 ID，请核对后重新导入。',
      NEURON_SIZE:'记忆文件超出本机导入容量，请按库导出。',
      NEURON_DENSE:'关键词产生了过多关系，请先精简通用关键词再导入。',
      NEURON_STORAGE:'本机记忆文件格式异常，请核对原导出文件。',
      NEURON_NO_CODEX:'当前用户尚无 Codex MEMORY.md，可选择自己的记忆导出文件。',
      ...founderMessages,...feedbackMessages,...repairMessages,...writebackMessages,...codeMessages,...sourceCandidateMessages,...deliveryMessages,
      ...localToolMessages,
      ...harnessMessages,
      ...wikiMessages,
      ...nativeToolMessages,
      ...extensionMessages,
      ...composerMessages,
      ...supplierMessages,
      ...programUpdateMessages,
      ...teacherMessages,
      AI_NOTE_TOO_LONG:'完整回答超过笔记容量，请选择需要的部分另存；没有截断或保存残文。',DAILY_LIMITS_REMOVED:'每日请求、token及费用预算限制已移除；这里仅保留用量记录。',OUTPUT_LIMIT_PROTOCOL_REQUIRED:'此模型协议要求填写单次输出上限，请在模型配置中主动设置；独砺不会自动填入限制。',
      REASONING_CHAT_TOOLS_UNSUPPORTED:'此官方GPT模型的当前思考模式需要Responses工具协议；现有Harness仅接通Chat工具组合，请选择兼容模型。普通Responses讲解可在模型配置中使用。',REASONING_PROTOCOL_MISMATCH:'思考接口模板与当前协议不符，请重新登记。',REASONING_UNREGISTERED:'该模型尚未登记思考强度档位。',REASONING_LEVEL_UNSUPPORTED:'所选思考档位不在当前模型支持列表中。',REASONING_OFF_UNSUPPORTED:'该模型不支持关闭思考，请选择受支持的强度或默认设置。',
      ...bridgeMessages,
      ...workforceMessages,
      ...workflowMessages,
      ...planningMessages,
      ...observationMessages,
      ...automationMessages,
      ...workshopMessages,...workshopLearningPackMessages,...learningBridgeMessages,...collectionMessages,...contentSourceMessages,...issuerMessages,...issuerRecoveryMessages,...updateMessages,
      ...reviewMessages,
      AI_YEAR_UNAVAILABLE:'当前没有该年度的可核验知识来源，未调用模型，也不会静默改用其他年度。',
      COMPARISON_INPUT_MIXED:'两版对照使用各自的条文依据，请移除单年度教材和画像选项。',
      COMPARISON_SOURCE_MISSING:'原题和新版都没有适用依据，请先补充一侧的条文。',
      AI_REFERENCE_YEAR_ACK_REQUIRED:'目标年度与2026资料不同，请明确同意本次作为基础参考。',
      AI_PREVIEW_CHANGED:'外发预览已变化，请重新核对后确认。',
      AI_PREVIEW_REVOKED:'本次外发授权已撤回；如需继续，请重新预览并明确确认。',
      AI_PREVIEW_EXPIRED:'本次外发预览已过期，请重新生成预览。',
      AI_PREVIEW_SESSION_CHANGED:'该预览属于另一运行实例，请在当前窗口重新准备并确认；未发送新的请求。',
      AI_PREVIEW_USED:'该预览已被使用，请查看原请求记录；新请求需要新的确认。',
      AI_REQUEST_IN_PROGRESS:'同一次请求仍在处理中，未再次调用供应商。',
      KNOWLEDGE_SOURCE_CHANGED:'教材或索引来源已变化，外发已阻止，请重新核对资料并预览。',
      KNOWLEDGE_SELECTION_REQUIRED:'请先在本机检索并勾选本次允许发送的证据。',
      PROFILE_SELECTION_REQUIRED:'计划建议至少需要你选择报考科目与可用时间字段。',
      AI_PLAN_SUBJECT_OUT_OF_SCOPE:'模型建议包含当前报考档案以外的科目，未创建计划；请先核对报考目标，或使用手动计划。',
      UNKNOWN_PRICING_ACK_REQUIRED:'该供应商单价尚未核验，请明确接受仅以次数和token控制本次测试，或配置可核验费率。',
      EVIDENCE_LIMIT_REACHED:'本次摘录超过6500字符，请减少选择范围。',
      EVIDENCE_QUALITY_INSUFFICIENT:'所选公式、表格或低质量OCR不足以支持确定计算/法律结论，请先核对原页。',
      PROVIDER_CONFIG_CHANGED:'供应商或模型配置已变化，请重新预览外发范围。',
      PROVIDER_KEY_SCOPE_CHANGE:'更换远程主机时不能沿用旧密钥，请为新的供应商明确填写密钥。原配置尚未修改。',
      OUTBOUND_PAYLOAD_CHANGED:'实际请求体与确认预览不一致，已阻止发送。',
      PROVIDER_RESULT_UNKNOWN:'原请求结果未知，未自动重发；请核对供应商记录，未知状态继续保留。',
      PROVIDER_REQUEST_IN_PROGRESS:'同一模型请求仍在进行，未重复发送。',
      PROVIDER_OPERATION_FINISHED:'该操作已经结束；新调用需要新的用户操作身份。',
      TOKEN_BUDGET_REACHED:'该供应商今日token预算不足，未发送请求。',
      COST_BUDGET_REACHED:'该供应商今日美元估算预算不足，未发送请求。',
      OUTPUT_LIMIT_REACHED:'输出上限超过该供应商当前预算配置，请调整后重新预览。',
      PRICING_REQUIRED:'尚未配置可核验费率，不能启用美元预算；次数和token上限仍独立生效。',
      COST_HISTORY_UNKNOWN:'当天存在尚未计价且可能已经发送的调用，补录价格不会把历史费用算成零；目前不能启用完整全天美元上限。',
      OPERATION_ID_REQUIRED:'付费请求缺少稳定操作标识，已阻止发送。请使用当前客户端重新确认请求。',
      SENSITIVE_INPUT_BLOCKED:'问题中疑似包含API密钥，请移除敏感值后再发送。',
      CORE_YEAR_UNAVAILABLE:'当前没有该年度的已登记内容，请明确选择可用年度作为参考。',
      CORE_REFERENCE_YEAR_ACK_REQUIRED:'资料年度与目标年度不同，请先明确同意作为历史/基础参考使用。',
      CORE_DRAFT_CHANGED:'草稿已在其他窗口变化；当前输入保留，请刷新后核对。',
      CORE_READING_CHANGED:'教材笔记已在其他窗口变化；请保留当前输入并核对最新版本。',
      CORE_READING_REVISION_INVALID:'阅读记录修订已超出可核对范围，请保留记录并检查本机数据。',
      CORE_ASSESSMENT_CHANGED:'自评记录已变化，请刷新后核对。',
      CORE_REVIEW_CHANGED:'复习记录已变化，请刷新后核对。',
      CORE_BACKUP_EXAM_CONFLICT:'备份答卷与本机同一答卷处于冲突分支，未导入任何记录。请保留两份学习备份并核对，不能把本机草稿与另一分支成绩直接合并。',
      CORE_EXAM_CHANGED:'答卷已在其他窗口变化，请刷新后核对已保存版本。',
      CORE_EXAM_SUBMITTED:'答卷已交卷，不能继续改写答案。',
      CORE_EXAM_NOT_SUBMITTED:'请先交卷，再进行参考自评。',
      CORE_EXAM_ASSESSMENT_REQUIRED:'请先按量规完成所有主观子题的参考自评。',
      CORE_EXAM_DURATION_INVALID:'演练时长不能超过当前年度该科目的标准时长。',
      SELF_ASSESSMENT_INVALID:'量规分项缺失或分数超出范围，请核对后重试。',
      ANSWER_PART_UNKNOWN:'答案包含不存在的题目或子题。',
      ANSWER_TYPE_INVALID:'答案类型、选项或数值格式与题型不匹配。',
      TEXTBOOK_SOURCE_UNAVAILABLE:'未连接该册教材原文件；请保留官方资产库目录，或重新配置本地教材路径。',
      TEXTBOOK_SOURCE_CHANGED:'教材摘要与登记版本不一致，当前拒绝读取。请重新分析并以新版本导入。',
      BOOK_SHELF_INVALID:'本机书架登记文件无效，请重新登记原书。',
      SHELF_BOOK_NOT_FOUND:'未找到这本书的本机原件，请检查资料磁盘。',
      SHELF_BOOK_CHANGED:'原书与登记版本不一致，请重新核对文件。',
      GUIDEBOOK_INDEX_MISSING:'这册的本机向量索引尚未就绪，仍可直接阅读原书。',
      GUIDEBOOK_INDEX_CHANGED:'检索期间原书或索引发生变化，请重试。',
      GUIDEBOOK_SOURCE_CHANGED:'当前文件与建索引时的原书不一致，请重新登记并建索引。',
      GUIDEBOOK_INDEX_INVALID:'索引校验失败，请重新建立本机索引。',
      TEXTBOOK_TEXT_UNAVAILABLE:'该册OCR辅助索引未连接；仍可阅读原PDF页面。',
      TEXTBOOK_PAGE_INVALID:'教材页码超出范围。',
      TEXTBOOK_QUERY_INVALID:'请输入2至80个字符的检索词。',
      TEXTBOOK_LOCAL_PATH_REQUIRED:'请填写本地绝对目录，不接受网络共享或远程URL。',
      PROFILE_CHANGED: '学习建档已在其他窗口改变，请重新打开档案并预览。',
      CONTENT_VERSION_CONFLICT: '相同内容标识与版本存在不同正文，请使用新版本号；原版本保持不变。',
      CONTENT_SELECTION_CHANGED: '另一窗口已更改常用版本。请刷新后重新选择。',
      CONTENT_FAMILY_MISMATCH: '请选择同一资料包的两个版本进行比较。',
      CONTENT_PREVIEW_CHANGED: '内容包与预览摘要不一致，请重新预览。',
      CONTENT_NOT_FOUND: '该内容版本或章节不存在。',
      CONTENT_LIMIT_REACHED: '本机内容包已达100个，请缩小导入范围。',
      CONTENT_PRACTICE_ACK_REQUIRED: '请先确认以演练模式使用未核验或非目标年度内容。',
      CONTENT_DRAFT_CHANGED: '该材料草稿已在另一处更新，当前草稿保留。请复制留存后重新选择材料以加载最新版本。',
      BACKUP_PREVIEW_CHANGED: '本机学习数据或备份内容已变化，请重新预览后再恢复。',
      PLAN_CHANGED: '学习预算、任务或进度已变化，请重新预览后再加入计划。',
      VERSION_CONFLICT: "笔记已在另一处更新。当前草稿保留，请刷新后核对，或另存一份。",
      BACKUP_CONFLICT: "备份中的作答与当前记录冲突，未导入任何数据。",
      BACKUP_DUPLICATE_RECORD: "备份包含重复标识，未导入任何数据。",
      STAGE_CONTENT_UNAVAILABLE: "当前阶段尚无可用演示题，请切回专业阶段体验。",
      QUESTION_NOT_FOUND: "没有找到此版本题目。",
      NOT_FOUND: "记录不存在。",
      EXAM_CONTEXT_MISMATCH: "考试体系或题目版本不匹配。",
      IDEMPOTENCY_CONFLICT: "重复请求的答案不一致，请刷新后重试。",
      URL_UNSAFE: "地址不能包含账户、查询参数或片段。",
      USE_BASE_URL: "请填写服务 Base URL，不要包含完整生成接口路径。",
      LOCAL_URL_NOT_ALLOWED: "本地模型仅允许 http://127.0.0.1:11434/api。",
      HTTPS_REQUIRED: "远程服务必须使用 HTTPS 的标准端口。",
      PRIVATE_ADDRESS_BLOCKED: "远程配置不能访问内网、保留地址或本地服务。",
      API_KEY_REQUIRED: "请填写该远程服务的 API Key。",
      ...planIssues,
      PROVIDER_UNAVAILABLE: "请选择已启用的模型服务。",
      DAILY_LIMIT_REACHED: "该服务已达到今日请求上限（按 UTC 日统计）。",
      PROVIDER_TIMEOUT: "模型服务超时，请稍后重试。",
      PROVIDER_CONNECTION_FAILED:
        "无法连接模型服务，请检查地址、网络和服务状态。",
      PROVIDER_INVALID_JSON: "服务返回了不兼容的响应。",
      PROVIDER_EMPTY_RESPONSE: "服务没有返回可用文本，请检查模型和协议。",
      REQUEST_CANCELLED: "请求已取消。",
      RESPONSE_TOO_LARGE: "服务响应过大，已停止读取。",
    };
    const e = error as Error;
    const code =
      e instanceof z.ZodError
        ? "INVALID_INPUT"
        : /^[A-Z][A-Z0-9_]*$/.test(e.message)
          ? e.message
          : "INTERNAL_ERROR";
    const status =
      code === "FOUNDER_SESSION_REQUIRED" || code === "FOUNDER_PASSWORD_INVALID" ? 401 : code === "FOUNDER_RATE_LIMIT" ? 429 : code === "FOUNDER_STATE_INVALID" ? 503 : code === "DAILY_LIMITS_REMOVED" ? 410 : code === "INTERNAL_ERROR"
        ? 500
        : code === "IDEMPOTENCY_CONFLICT" || code === "VERSION_CONFLICT" || /_CHANGED$/.test(code)
          ? 409
          : code.endsWith("NOT_FOUND")
            ? 404
            : 400;
    const message =
      labels[code] ??
      (code.startsWith("PROVIDER_HTTP_")
        ? `模型服务拒绝了请求（HTTP ${code.split("_").at(-1)}），请检查密钥、模型权限或余额。`
        : code === "INVALID_INPUT"
          ? "输入格式不正确，请检查必填字段与长度。"
          : "操作未完成，请稍后再试。");
    reply.code(status).send({ error: code, message, requestId: req.id });
  });
  const state = () => ({
    learningCore:core.snapshot(),
    p2: p2.snapshot(),
    studyHub: studyHub.snapshot(),
    runtime: {
      mode: options.desktopToken ? "desktop" : "local-personal",
      appVersion,
    },
    profile: learning.profile(),
    questions: publicQuestions(),
    attempts: questions.all(),
    tasks: learning.tasks(),
    notes: knowledge.all(),
    providers: gateway.list(),
    modelRuns: gateway.runs(),
  });
  app.get("/api/health", async () => ({
    app: "zhiheng-cpa",
    ok: true,
    mode: options.desktopToken ? "desktop" : "local-personal",
    version: appVersion,
  }));
  app.get("/api/state", async () => state());
  const displayPreferences=store.scope<EyeComfort>('display.eyeComfort');
  app.get('/api/display/eye-comfort',()=>displayPreferences.get('local')??defaultEyeComfort);
  app.put('/api/display/eye-comfort',req=>{
    const value=z.strictObject({enabled:z.boolean(),strength:z.number().int().min(0).max(100)}).parse(req.body);
    displayPreferences.put('local',value);
    return value;
  });
  app.get('/api/release', async () => releaseInformation(appVersion, options.desktopToken ? 'desktop' : 'local-personal'));
  app.get('/api/release/update/status',async()=>programUpdates.snapshot());
  app.post('/api/release/update/prepare',async req=>programUpdates.prepare(req.body));
  app.post('/api/release/update/install',async req=>programUpdates.install(req.body));
  app.post('/api/release/update/dismiss',async()=>programUpdates.dismiss());
  app.get("/api/export", async () => ({
    formatVersion: 4,
    exportedAt: new Date().toISOString(),
    profile:learning.profile(),
    attempts:questions.all(),
    tasks:learning.tasks(),
    notes:knowledge.all(),
    studyProgress: studyHub.exportProgress(),
    p2Data: p2.exportData(),
    coreData: core.exportData(),
  }));
  app.get('/api/learning/core',async()=>core.snapshot());
  app.post('/api/learning/core/library/connect',async req=>{const value=core.connectLibrary(req.body);ai.revokeAll();readTools.revokeAll();await retrieval.dispose();retrieval=makeRetrieval();return value;});
  app.get('/api/learning/core/agent-context',async()=>core.agentContext());
  app.get('/api/founder/state',async(req,reply)=>{const r=managementRequest(req);if(r.setCookie)reply.header('Set-Cookie',r.setCookie);return founder.state(r.actor);});
  app.post('/api/founder/setup',async req=>founder.change(managementRequest(req).actor,req.body,'setup'));
  app.post('/api/founder/unlock',async req=>founder.unlock(managementRequest(req).actor,req.body));
  app.post('/api/founder/credential',async req=>founder.change(managementRequest(req).actor,req.body,'credential'));
  app.post('/api/founder/recover',async req=>founder.change(managementRequest(req).actor,req.body,'recover'));
  app.post('/api/founder/disable',async req=>founder.change(managementRequest(req).actor,req.body,'disable'));
  app.post('/api/founder/lock',async req=>{z.strictObject({}).parse(req.body);return founder.lock(managementRequest(req).actor);});
  app.post('/api/founder/lock-all',async req=>{z.strictObject({}).parse(req.body);return founder.lockAll(managementRequest(req).actor);});
  app.post('/api/founder/sessions/revoke',async req=>founder.revokeSession(managementRequest(req).actor,req.body));
  app.post('/api/founder/grants/revoke',async req=>founder.revokeGrant(req.body));
  registerDliRoutes(app, dli);
  const launcher = options.privateRuntimeLauncher ?? [
    resolve('services/knowledge/private-runtime/launch.mjs'),resolve('../../services/knowledge/private-runtime/launch.mjs'),
  ].find(path=>existsSync(path));
  registerNativeKnowledge(app,account,resolve(knowledgeDir??dirname(resolve(options.dataPath)),'weknora-private'),
    options.privateRuntime??(async identity=>{
      if(!launcher)throw Error('PRIVATE_RUNTIME_MISSING');
      const {launchPrivateRuntime}=await import(pathToFileURL(launcher).href);
      const runtime=await launchPrivateRuntime({...identity,runtimeDirectory:options.privateRuntimeDirectory});
      try{await preparePrivateLibrary(runtime,identity.directory);return runtime;}
      catch(error){await runtime.close();throw error;}
    }),privateKnowledgeModels(store,options.vaultKey,
      options.personalEmbeddingDir??resolve(homedir(),'.duli','models','bge-m3'),options.embeddingRuntimeDir));
  registerPublishedLibrary(app, account);
  const knowledgeWorkspaces=registerKnowledgeWorkspaces(app, account, knowledgeDir ? resolve(knowledgeDir, 'workspaces') : undefined);
  registerPlanRoutes(app, chatGptPlan, gateway);
  app.addHook('onClose', async () => {chatGptPlan.close();});
  app.get('/api/local-tools/state',async()=>readTools.snapshot());
  app.get('/api/harness/component',async req=>{const query=z.object({engine:z.literal('dsh').default('dsh'),conversationId:z.string().uuid().optional()}).parse(req.query);return harness.inspectComponent(query.engine,query.conversationId);});
  app.post('/api/harness/component/install',async req=>{z.strictObject({acknowledge:z.literal(true)}).parse(req.body);return harness.component.install();});
  app.get('/api/learning-bridge/state',async()=>learningBridge.state());
  app.get('/api/neurons',()=>neurons.state());
  app.get('/api/book-shelf',()=>shelf.folders());
  app.get<{Params:{id:string}}>('/api/book-shelf/guides/:id/pdf',(req,reply)=>shelf.stream(req.params.id,req.headers.range,reply));
  app.post('/api/book-shelf/search',async(req,reply)=>{
    const input=z.strictObject({bookId:z.enum(['dongao-upper','dongao-middle','dongao-lower']),query:z.string().trim().min(2).max(200)}).parse(req.body);
    const registered=await shelf.guide(input.bookId);
    if(!knowledgeDir)throw Error('SHELF_BOOK_NOT_FOUND');
    let index=guideIndexes.get(registered.sourceRoot);
    if(!index){
      index=guidebooksService({sourceRoot:registered.sourceRoot,indexDir:resolve(knowledgeDir,'guidebooks'),modelDir:options.embeddingModelDir??resolve(process.env.DULI_WORKSPACE_ROOT??process.cwd(),'assets/models/bge-small-zh-v1.5'),runtimeDir:options.embeddingRuntimeDir});
      guideIndexes.set(registered.sourceRoot,index);
    }
    const abort=new AbortController();reply.raw.on('close',()=>{if(!reply.raw.writableEnded)abort.abort();});
    const hits=await index.search({...input,limit:6},abort.signal);
    if(hits.some(hit=>hit.sourceSha256!==registered.sha256))throw Error('GUIDEBOOK_SOURCE_CHANGED');
    return {hits};
  });
  app.get('/api/assistant',()=>assistant.state());
  app.put('/api/assistant/model',req=>assistant.model(req.body));
  app.delete('/api/assistant/history',()=>assistant.clear());
  app.post('/api/assistant/receipts',req=>assistant.receipt(req.body));
  app.post('/api/assistant/ask',{bodyLimit:harnessTransportBytes},async(req,reply)=>{
    const abort=new AbortController();reply.raw.on('close',()=>{if(!reply.raw.writableEnded)abort.abort();});
    return assistant.ask(req.body,abort.signal);
  });
  app.post('/api/neurons/codex',req=>{z.strictObject({}).parse(req.body);return neurons.readCodex();});
  app.post('/api/neurons/import',{bodyLimit:26*1024*1024},req=>{
    const input=z.strictObject({name:z.string().min(1).max(255).regex(/^[^\\/:*?"<>|]+\.(json|md)$/i),text:z.string().min(1)}).parse(req.body);
    return neurons.importFile(input.name,input.text);
  });
  app.post('/api/learning-bridge/goals/previews',async req=>learningBridge.goalPreview(req.body));
  app.post('/api/learning-bridge/goals',async req=>learningBridge.createGoal(req.body));
  app.post<{Params:{id:string}}>('/api/learning-bridge/goals/:id/import-previews',async req=>learningBridge.importPreview(z.string().uuid().parse(req.params.id),req.body));
  app.post<{Params:{id:string}}>('/api/learning-bridge/goals/:id/import',async req=>learningBridge.importDocument(z.string().uuid().parse(req.params.id),req.body));
  app.post<{Params:{id:string}}>('/api/learning-bridge/goals/:id/save-previews',async req=>learningBridge.savePreview(z.string().uuid().parse(req.params.id),req.body));
  app.post<{Params:{id:string}}>('/api/learning-bridge/goals/:id/save',async req=>learningBridge.save(z.string().uuid().parse(req.params.id),req.body));
  app.get('/api/harness/state',async()=>harness.state());
  app.get('/api/harness/logs',req=>harness.logs(z.strictObject({engine:z.enum(['dsh','openhands']),conversationId:z.string().uuid().optional(),sessionId:z.string().uuid().optional(),before:z.string().max(80).regex(/^\d{4}-\d\d-\d\dT[\d:.]+Z\|[a-f0-9-]{36}$/i).optional()}).parse(req.query)));
  app.get('/api/workforce/state',async()=>workforce.snapshot());
  app.get('/api/workflows/state',async()=>workflows.state());
  app.post('/api/workflows',async req=>workflows.create(req.body));
  app.post('/api/workflows/template',async req=>workflows.template(req.body));
  app.put<{Params:{id:string}}>('/api/workflows/:id',async req=>workflows.update(z.string().uuid().parse(req.params.id),req.body));
  app.post<{Params:{id:string}}>('/api/workflows/:id/run-preview',async req=>workflows.previewRun(z.string().uuid().parse(req.params.id),req.body));
  app.post<{Params:{id:string}}>('/api/workflows/:id/runs',async req=>workflows.createRun(z.string().uuid().parse(req.params.id),req.body));
  app.get<{Params:{id:string}}>('/api/workflows/runs/:id',async req=>workflows.runView(z.string().uuid().parse(req.params.id)));
  app.post<{Params:{id:string,nodeId:string}}>('/api/workflows/runs/:id/nodes/:nodeId/prepare',async req=>workflows.prepareNode(z.string().uuid().parse(req.params.id),z.string().uuid().parse(req.params.nodeId),req.body));
  app.post<{Params:{id:string,nodeId:string}}>('/api/workflows/runs/:id/nodes/:nodeId/review',async req=>workflows.review(z.string().uuid().parse(req.params.id),z.string().uuid().parse(req.params.nodeId),req.body));
  app.post<{Params:{id:string}}>('/api/workflows/runs/:id/cancel',async req=>{z.strictObject({}).parse(req.body);return workflows.cancel(z.string().uuid().parse(req.params.id));});
  app.post('/api/workforce/agents',async req=>workforce.createAgent(req.body));
  app.put<{Params:{id:string}}>('/api/workforce/agents/:id',async req=>workforce.updateAgent(z.string().uuid().parse(req.params.id),req.body));
  app.post('/api/workforce/items',async req=>workforce.createItem(req.body));
  app.put<{Params:{id:string}}>('/api/workforce/items/:id',async req=>workforce.updateItem(z.string().uuid().parse(req.params.id),req.body));
  app.get<{Params:{id:string}}>('/api/workforce/items/:id',async req=>workforce.detail(z.string().uuid().parse(req.params.id)));
  app.post<{Params:{id:string}}>('/api/workforce/items/:id/prepare',async req=>workforce.prepare(z.string().uuid().parse(req.params.id),req.body));
  app.post<{Params:{id:string}}>('/api/workforce/items/:id/review',async req=>workforce.review(z.string().uuid().parse(req.params.id),req.body));
  const requireBridgeOwner=()=>{if(!options.desktopToken)throw Error('BRIDGE_DESKTOP_REQUIRED');};
  const requireWritebackDesktop=()=>{if(!options.desktopToken||writebackConfig?.exclusiveDesktopOwner!==true)throw Error('WRITEBACK_UNAVAILABLE');};
  app.get('/api/original-writeback/state',async req=>originalWrites.state(z.object({workRunId:z.string().uuid()}).parse(req.query).workRunId));
  app.post('/api/original-writeback/previews',async req=>originalWrites.preview(req.body));
  app.post<{Params:{id:string}}>('/api/original-writeback/contracts/:id/execute',async req=>originalWrites.execute(z.string().uuid().parse(req.params.id),req.body));
  app.post<{Params:{id:string}}>('/api/original-writeback/contracts/:id/revoke',async req=>{requireWritebackDesktop();z.strictObject({}).parse(req.body);return originalWrites.revoke(z.string().uuid().parse(req.params.id));});
  app.post<{Params:{id:string}}>('/api/original-writeback/operations/:id/stop',async req=>{requireWritebackDesktop();z.strictObject({}).parse(req.body);return originalWrites.stop(z.string().uuid().parse(req.params.id));});
  app.post<{Params:{id:string}}>('/api/original-writeback/operations/:id/restore-preview',async req=>originalWrites.restorePreview(z.string().uuid().parse(req.params.id),req.body));
  app.get<{Params:{id:string}}>('/api/original-writeback/operations/:id/backup',async(req,reply)=>{requireWritebackDesktop();const f=originalWrites.downloadBackup(z.string().uuid().parse(req.params.id));return {filename:f.filename,contentBase64:f.bytes.toString('base64'),sha256:createHash('sha256').update(f.bytes).digest('hex')};});
  app.get('/api/code-workspaces/state',async req=>codeWorkspaces.state(z.object({proposalId:z.string().uuid()}).parse(req.query).proposalId));
  app.get('/api/source-candidates/state',async req=>sourceCandidates.state(z.object({workspaceId:z.string().uuid()}).parse(req.query).workspaceId));
  app.get('/api/repair-deliveries/state',async req=>repairDeliveries.state(z.object({proposalId:z.string().uuid().optional()}).parse(req.query).proposalId));
  app.post('/api/repair-deliveries/previews',async req=>repairDeliveries.preview(req.body));
  app.post('/api/repair-deliveries',async req=>repairDeliveries.create(req.body));
  app.post<{Params:{id:string}}>('/api/repair-deliveries/:id/ack',async req=>repairDeliveries.ack(req.params.id,req.body));
  app.post<{Params:{id:string}}>('/api/repair-deliveries/:id/adoption',async req=>repairDeliveries.adoption(req.params.id,req.body));
  app.post<{Params:{id:string}}>('/api/repair-deliveries/:id/withdraw',async req=>repairDeliveries.withdraw(req.params.id,req.body));
  app.get<{Params:{id:string}}>('/api/repair-deliveries/:id/export',async(req,reply)=>{
    const format=z.object({format:z.enum(['md','json'])}).parse(req.query).format;
    const result=repairDeliveries.exportRecord(req.params.id,format);
    return reply.type(format==='json'?'application/json; charset=utf-8':'text/markdown; charset=utf-8').header('Content-Disposition','attachment; filename="'+result.filename+'"').send(result.bytes);
  });
  app.post<{Params:{id:string}}>('/api/source-candidates/:id/adopt',async req=>{requireBridgeOwner();return sourceCandidates.adopt(z.string().uuid().parse(req.params.id),req.body);});
  app.post<{Params:{id:string}}>('/api/source-candidates/:id/verification',async req=>{requireBridgeOwner();return sourceCandidates.verify(z.string().uuid().parse(req.params.id),req.body);});
  app.post('/api/code-workspaces/component/install',async req=>{if(!codeOwned())throw Error('CODE_DESKTOP_REQUIRED');return codeComponents.install(z.strictObject({componentHash:z.string().regex(/^[a-f0-9]{64}$/),acknowledge:z.literal(true)}).parse(req.body));});
  app.post('/api/code-workspaces',{bodyLimit:2*1024*1024},async req=>codeWorkspaces.create(req.body));
  app.get<{Params:{id:string}}>('/api/code-workspaces/:id',async req=>codeWorkspaces.detail(z.string().uuid().parse(req.params.id)));
  app.post<{Params:{id:string}}>('/api/code-workspaces/:id/previews',{bodyLimit:2*1024*1024},async req=>codeWorkspaces.preview(z.string().uuid().parse(req.params.id),req.body));
  app.post<{Params:{id:string}}>('/api/code-workspaces/contracts/:id/approve',async req=>codeWorkspaces.approve(z.string().uuid().parse(req.params.id),req.body));
  app.post<{Params:{id:string}}>('/api/code-workspaces/contracts/:id/execute',async req=>codeWorkspaces.execute(z.string().uuid().parse(req.params.id),req.body));
  app.post<{Params:{id:string}}>('/api/code-workspaces/contracts/:id/revoke',async req=>{z.strictObject({}).parse(req.body);return codeWorkspaces.revoke(z.string().uuid().parse(req.params.id));});
  app.post<{Params:{id:string}}>('/api/code-workspaces/runs/:id/stop',async req=>{z.strictObject({}).parse(req.body);return codeWorkspaces.stop(z.string().uuid().parse(req.params.id));});
  app.post<{Params:{id:string}}>('/api/code-workspaces/runs/:id/cleanup',async req=>codeWorkspaces.cleanup(z.string().uuid().parse(req.params.id),req.body));
  app.post<{Params:{id:string}}>('/api/code-workspaces/runs/:id/rollback',async req=>codeWorkspaces.rollback(z.string().uuid().parse(req.params.id),req.body));
  for(const kind of ['archive','baseline-archive'] as const)app.get<{Params:{id:string}}>('/api/code-workspaces/:id/'+kind,async(req,reply)=>{const f=await codeWorkspaces.archive(z.string().uuid().parse(req.params.id),kind==='baseline-archive');return reply.type('application/zip').header('Content-Disposition','attachment; filename="'+f.filename+'"').send(f.bytes);});
  app.get('/api/repair-workspaces/state',async req=>repairs.state(z.object({proposalId:z.string().uuid()}).parse(req.query).proposalId));
  app.post('/api/repair-workspaces',{bodyLimit:512*1024},async req=>repairs.create(req.body));
  app.post<{Params:{id:string}}>('/api/repair-workspaces/:id/previews',async req=>repairs.preview(z.string().uuid().parse(req.params.id),req.body));
  app.post<{Params:{id:string}}>('/api/repair-workspaces/contracts/:id/approve',async req=>repairs.approve(z.string().uuid().parse(req.params.id),req.body));
  app.post<{Params:{id:string}}>('/api/repair-workspaces/contracts/:id/execute',async req=>repairs.execute(z.string().uuid().parse(req.params.id),req.body));
  app.post<{Params:{id:string}}>('/api/repair-workspaces/contracts/:id/revoke',async req=>{z.strictObject({}).parse(req.body);return repairs.revoke(z.string().uuid().parse(req.params.id));});
  app.post<{Params:{id:string}}>('/api/repair-workspaces/runs/:id/stop',async req=>{z.strictObject({}).parse(req.body);return repairs.stop(z.string().uuid().parse(req.params.id));});
  app.post<{Params:{id:string}}>('/api/repair-workspaces/runs/:id/rollback',async req=>repairs.rollback(z.string().uuid().parse(req.params.id),req.body));
  for(const kind of ['file','baseline'] as const)app.get<{Params:{id:string}}>('/api/repair-workspaces/:id/'+kind,async(req,reply)=>{const id=z.string().uuid().parse(req.params.id),f=kind==='baseline'?repairs.downloadBaseline(id):repairs.download(id);return reply.type('application/json; charset=utf-8').header('Content-Disposition',"attachment; filename=repair.json; filename*=UTF-8''"+encodeURIComponent(f.filename)).send(f.bytes);});
  app.get('/api/feedback/state',async()=>({tickets:feedback.list()}));
  app.post('/api/feedback/tickets',async req=>feedback.create(req.body));
  app.get<{Params:{id:string}}>('/api/feedback/tickets/:id',async req=>feedback.detail(z.string().uuid().parse(req.params.id)));
  app.put<{Params:{id:string}}>('/api/feedback/tickets/:id',async req=>feedback.update(z.string().uuid().parse(req.params.id),req.body));
  app.post<{Params:{id:string}}>('/api/feedback/tickets/:id/transition',async req=>feedback.transition(z.string().uuid().parse(req.params.id),req.body));
  app.post<{Params:{id:string}}>('/api/feedback/proposals/:id/decision',async req=>feedback.decide(z.string().uuid().parse(req.params.id),req.body));
  app.post<{Params:{id:string}}>('/api/feedback/proposals/:id/verification',async req=>feedback.verify(z.string().uuid().parse(req.params.id),req.body));
  app.get('/api/developer-bridge/state',async()=>options.desktopToken?bridge.state():{workspaces:[],grants:[],audits:[],connector:{available:false,transport:'stdio',message:'请从独砺桌面应用授权开发者通道；Web模式不提供诊断授权。'}});
  app.post('/api/developer-bridge/previews',async req=>{requireBridgeOwner();return bridge.preview(req.body);});
  app.post('/api/developer-bridge/grants',async req=>{requireBridgeOwner();return bridge.issue(req.body);});
  app.post<{Params:{id:string}}>('/api/developer-bridge/grants/:id/revoke',async req=>{requireBridgeOwner();return bridge.revoke(z.string().uuid().parse(req.params.id),z.strictObject({revision:z.number().int().positive()}).parse(req.body).revision);});
  app.get<{Params:{id:string}}>('/api/developer-bridge/grants/:id/preview',async req=>{requireBridgeOwner();return bridge.approved(z.string().uuid().parse(req.params.id));});
  const wiki=registerWikiRoutes(app,store,options.vaultKey,{gateway,retrieval:()=>retrieval,paths:wikiLayaPaths(options.wikiLayaScript??resolve('apps/zhiheng/desktop/wiki-laya.py'))});
  classroom=registerClassroomRoutes(app,store,options.vaultKey,{memory,knowledge:knowledgeWorkspaces,catalog:()=>core.snapshot().catalog,retrieval:()=>retrieval,teachers,gateway,dataDir:dirname(resolve(options.dataPath)),pythonPath:options.classroomPythonPath??process.env.DULI_DEEPTUTOR_PYTHON??resolve(homedir(),'.duli','runtimes','deeptutor-1.7.4','Scripts','python.exe'),launcherPath:options.classroomLauncherPath});
  app.get<{Params:{id:string}}>('/api/harness/memory-sharing/:id',req=>harness.memorySharing(z.string().uuid().parse(req.params.id)));
  app.put<{Params:{id:string}}>('/api/harness/memory-sharing/:id',req=>harness.setMemorySharing(z.string().uuid().parse(req.params.id),req.body));
  app.get('/api/harness/presets',()=>presets.list());
  app.put('/api/harness/presets/default',req=>presets.setDefault(z.strictObject({id:presetIdSchema}).parse(req.body).id));
  app.post('/api/harness/presets',req=>presets.save(req.body));
  app.put<{Params:{id:string}}>('/api/harness/presets/:id',req=>presets.save(req.body,presetIdSchema.parse(req.params.id)));
  app.get('/api/harness/tools',req=>{
    const input=z.strictObject({engine:z.literal('dsh'),mode:z.enum(['live','local-rehearsal']),
      presetId:presetIdSchema.optional(),candidate:z.enum(['0','1']).default('0'),native:z.enum(['0','1']).default('1'),
      conversationId:z.string().uuid().optional(),sessionId:z.string().uuid().optional()}).parse(req.query);
    return harness.toolCatalog({...input,candidate:input.candidate==='1',native:input.native==='1'});
  });
  app.get('/api/harness/workspace',async()=>harness.workspaceState());
  app.get('/api/harness/projects/location',req=>harness.workspace.projectLocation(z.object({operationId:z.string().uuid().optional()}).parse(req.query).operationId));
  let pickingProjectDirectory=false;
  app.post('/api/harness/projects/pick-directory',async req=>{
    z.strictObject({}).parse(req.body??{});
    if(!options.projectWorkspace?.pickDirectory)throw Error('COMPOSER_DESKTOP_PICKER_REQUIRED');
    if(pickingProjectDirectory)throw Error('COMPOSER_DIRECTORY_PICKER_BUSY');
    pickingProjectDirectory=true;
    try{return {path:await options.projectWorkspace.pickDirectory()};}finally{pickingProjectDirectory=false;}
  });
  app.get('/api/harness/resources',req=>{
    const input=z.object({kind:z.enum(['workflow','asset','file']),projectId:z.string().uuid().nullable().optional(),query:z.string().max(120).default(''),
      directory:z.string().max(1024).default(''),offset:z.coerce.number().int().min(0).max(100000).default(0)}).parse(req.query);
    return composerResources.list({...input,projectId:input.projectId??null});
  });
  app.post('/api/harness/projects',async req=>harness.workspace.createProject(req.body));
  app.patch<{Params:{id:string}}>('/api/harness/projects/:id',async req=>harness.workspace.renameProject(z.string().uuid().parse(req.params.id),z.strictObject({name:z.string()}).parse(req.body).name));
  app.post('/api/harness/conversations',async(req,reply)=>{
    const classroomId=(req.body as {classroomId?:unknown}|null)?.classroomId;
    if(typeof classroomId==='string'){
      try{classroom?.assertDelegatable(classroomId);}catch(error){
        if(error instanceof Error&&error.message==='CLASSROOM_KNOWLEDGE_READ_ONLY')return reply.code(400).send({error:'CLASSROOM_KNOWLEDGE_READ_ONLY',message:'知识库历史课程仅供查看，无法新建相关练习。'});
        throw error;
      }
    }
    return harness.workspace.createConversation(req.body);
  });
  app.get<{Params:{id:string}}>('/api/harness/conversations/:id',async req=>harness.conversationHistory(z.string().uuid().parse(req.params.id)));
  app.patch<{Params:{id:string}}>('/api/harness/conversations/:id',async req=>harness.updateConversation(z.string().uuid().parse(req.params.id),req.body));
  app.get<{Params:{id:string}}>('/api/harness/history/:id',async req=>harness.legacyHistory(z.string().uuid().parse(req.params.id)));
  app.get<{Params:{id:string}}>('/api/harness/candidates/:id',async req=>harness.workspace.candidate(z.string().uuid().parse(req.params.id)));
  app.get<{Params:{id:string}}>('/api/harness/candidates/:id/download',async(req,reply)=>{const d=harness.workspace.candidate(z.string().uuid().parse(req.params.id));return reply.type('text/markdown; charset=utf-8').header('Content-Disposition',`attachment; filename="duli-candidate-${d.id}.md"`).send(d.content);});
  app.get('/api/extensions', () => extensions.snapshot());
  app.get('/api/extensions/skills', req => ({ skills: extensions.skillOptions(z.literal('dsh').parse((req.query as any).engine)) }));
  app.post('/api/extensions/preview', { bodyLimit: 6 * 1024 * 1024 }, req => extensions.preview(req.body));
  app.post('/api/extensions/import', req => extensions.importPackage(req.body));
  app.get<{Params:{key:string}}>('/api/extensions/:key', req => extensions.detail(req.params.key));
  app.put<{Params:{key:string}}>('/api/extensions/:key/enabled', req => extensions.setEnabled(req.params.key, req.body));
  app.delete<{Params:{key:string}}>('/api/extensions/:key', req => extensions.remove(req.params.key, req.body));
  app.post<{Params:{key:string}}>('/api/extensions/:key/restore', req => extensions.restore(req.params.key, req.body));
  app.post<{Params:{key:string;serverId:string}}>('/api/extensions/:key/mcp/:serverId/probe', req => extensions.probe(req.params.key, req.params.serverId, req.body));
  app.post('/api/harness/previews',{bodyLimit:harnessTransportBytes},async req=>harness.preview(req.body));
  app.post('/api/harness/sessions',async req=>harness.start(req.body));
  const harnessPage=(headers:Record<string,unknown>)=>{const token=headers['x-duli-harness-page'];if(typeof token!=='string'||token.length>100)throw Error('HARNESS_PAGE_REQUIRED');return token;};
  app.get<{Params:{id:string}}>('/api/harness/sessions/:id/stream',async(req,reply)=>{
    const id=z.string().uuid().parse(req.params.id),token=harnessPage(req.headers);harness.session(id,token);
    reply.hijack();reply.raw.writeHead(200,{'Content-Type':'text/event-stream; charset=utf-8','Cache-Control':'no-store','X-Accel-Buffering':'no','Connection':'keep-alive'});reply.raw.flushHeaders();
    let unsub=()=>{},closed=false;const cleanup=()=>{closed=true;clearInterval(keepAlive);unsub();};
    const keepAlive=setInterval(()=>{if(!closed)reply.raw.write(': heartbeat\n\n');},10000);
    reply.raw.on('close',cleanup);reply.raw.on('error',cleanup);
    unsub=harness.subscribe(id,token,s=>{if(closed)return;if(reply.raw.writableLength>512*1024){reply.raw.destroy();cleanup();return;}reply.raw.write('event: session\ndata: '+JSON.stringify(s)+'\n\n');});
    if(closed)unsub();
  });
  app.get<{Params:{id:string}}>('/api/harness/sessions/:id',async req=>harness.session(z.string().uuid().parse(req.params.id),harnessPage(req.headers)));
  app.post<{Params:{id:string}}>('/api/harness/sessions/:id/heartbeat',async req=>harness.heartbeat(z.string().uuid().parse(req.params.id),harnessPage(req.headers),harnessHeartbeatSchema.parse(req.body).visible));
  app.post<{Params:{id:string}}>('/api/harness/sessions/:id/tool-consent',req=>harness.decideTools(z.string().uuid().parse(req.params.id),harnessPage(req.headers),req.body));
  app.post<{Params:{id:string}}>('/api/harness/sessions/:id/confirm',async req=>harness.confirm(z.string().uuid().parse(req.params.id),harnessPage(req.headers),req.body));
  app.post<{Params:{id:string}}>('/api/harness/sessions/:id/stop',async req=>{z.strictObject({}).parse(req.body);return harness.stop(z.string().uuid().parse(req.params.id));});
  app.post('/api/local-tools/previews',async req=>readTools.preview(req.body));
  app.post('/api/local-tools/grants',async req=>readTools.issue(req.body));
  app.post('/api/local-tools/invoke',async(req,reply)=>{
    const capability=req.headers['x-duli-read-capability'];
    if(typeof capability!=='string'||capability.length>100)throw Error('READ_CAPABILITY_INVALID');
    const abort=new AbortController();reply.raw.on('close',()=>{if(!reply.raw.writableEnded)abort.abort();});
    return readTools.invoke(req.body,capability,abort.signal);
  });
  app.post<{Params:{id:string}}>('/api/local-tools/grants/:id/revoke',async req=>{
    const id=z.string().uuid().parse(req.params.id),{revision}=z.strictObject({revision:z.number().int().positive()}).parse(req.body);
    return readTools.revoke(id,revision);
  });
  app.post<{Params:{id:string,operationId:string}}>('/api/local-tools/grants/:id/calls/:operationId/cancel',async req=>{
    z.strictObject({}).parse(req.body);return readTools.cancel(z.string().uuid().parse(req.params.id),z.string().uuid().parse(req.params.operationId));
  });
  app.get('/api/review-center/state',async req=>reviewCenter.state(req.query));
  app.post('/api/review-center/ack',async req=>reviewCenter.ack(req.body));
  app.post('/api/review-center/resolve',async req=>reviewCenter.resolve(req.body));
  app.post('/api/review-center/action-previews',async req=>reviewCenter.actionPreview(req.body));
  app.post('/api/review-center/actions',async req=>reviewCenter.perform(req.body));
  app.get<{Params:{id:string}}>('/api/review-center/actions/:id',async req=>reviewCenter.actionReceipt(req.params.id));
  app.post('/api/review-center/reports',async req=>reviewCenter.report(req.body));
  app.get<{Params:{id:string}}>('/api/review-center/reports/:id/file',async(req,reply)=>{const r=reviewCenter.reportFile(req.params.id);return reply.type(r.meta.format==='json'?'application/json; charset=utf-8':'text/markdown; charset=utf-8').header('Content-Disposition',`attachment; filename="Duli-review.${r.meta.format}"; filename*=UTF-8''${encodeURIComponent(r.meta.filename)}`).send(r.bytes);});
  app.get('/api/content-workshop/state',async()=>contentWorkshop.state());
  app.post('/api/content-workshop/previews',async(req,reply)=>{const abort=new AbortController();reply.raw.on('close',()=>{if(!reply.raw.writableEnded)abort.abort();});return contentWorkshop.preview(req.body,abort.signal);});
  app.post('/api/content-workshop/documents',async(req,reply)=>{const abort=new AbortController();reply.raw.on('close',()=>{if(!reply.raw.writableEnded)abort.abort();});return contentWorkshop.create(req.body,abort.signal);});
  app.get<{Params:{id:string}}>('/api/content-workshop/documents/:id',async req=>{const q=z.object({revision:z.coerce.number().int().positive().optional()}).parse(req.query);return contentWorkshop.view(z.string().uuid().parse(req.params.id),q.revision);});
  app.put<{Params:{id:string}}>('/api/content-workshop/documents/:id',{bodyLimit:512*1024},async req=>contentWorkshop.update(z.string().uuid().parse(req.params.id),req.body));
  app.post<{Params:{id:string}}>('/api/content-workshop/documents/:id/sources',async(req,reply)=>{const abort=new AbortController();reply.raw.on('close',()=>{if(!reply.raw.writableEnded)abort.abort();});return contentWorkshop.addSource(z.string().uuid().parse(req.params.id),req.body,abort.signal);});
  app.get<{Params:{id:string}}>('/api/content-workshop/documents/:id/layout',async req=>contentWorkshop.layout(z.string().uuid().parse(req.params.id)));
  app.post<{Params:{id:string}}>('/api/content-workshop/documents/:id/reviews',async req=>contentWorkshop.review(z.string().uuid().parse(req.params.id),req.body));
  app.post<{Params:{id:string}}>('/api/content-workshop/documents/:id/exports',async req=>contentWorkshop.exportDocument(z.string().uuid().parse(req.params.id),req.body));
  app.get<{Params:{id:string}}>('/api/content-workshop/exports/:id/file',async(req,reply)=>{const value=contentWorkshop.file(z.string().uuid().parse(req.params.id));return reply.type(value.meta.format==='pptx'?'application/vnd.openxmlformats-officedocument.presentationml.presentation':value.meta.format==='json'?'application/json; charset=utf-8':'text/markdown; charset=utf-8').header('Content-Disposition',`attachment; filename="Duli-content.${value.meta.format}"; filename*=UTF-8''${encodeURIComponent(value.meta.filename)}`).send(value.bytes);});
  app.post('/api/content-workshop/compare',async(req,reply)=>{const abort=new AbortController();reply.raw.on('close',()=>{if(!reply.raw.writableEnded)abort.abort();});return contentWorkshop.compare(req.body,abort.signal);});
  app.post('/api/content-workshop/writing-previews',async req=>contentWorkshop.writingPreview(req.body));
  app.post('/api/content-workshop/writing-confirm',async req=>contentWorkshop.writingConfirm(req.body));
  app.post<{Params:{id:string}}>('/api/content-workshop/documents/:id/learning-pack/preview',async req=>workshopLearningPacks.preview(z.string().uuid().parse(req.params.id),req.body));
  app.post<{Params:{id:string}}>('/api/content-workshop/documents/:id/learning-pack/import',async req=>workshopLearningPacks.importPack(z.string().uuid().parse(req.params.id),req.body));
  app.post<{Params:{id:string}}>('/api/content-workshop/documents/:id/learning-pack/export',async req=>workshopLearningPacks.exportPack(z.string().uuid().parse(req.params.id),req.body));
  app.get('/api/automation-rules/state',async()=>automation.state());
  app.post('/api/automation-rules/rules',async req=>automation.create(req.body));
  app.put<{Params:{id:string}}>('/api/automation-rules/rules/:id',async req=>automation.update(z.string().uuid().parse(req.params.id),req.body));
  app.post<{Params:{id:string}}>('/api/automation-rules/rules/:id/preview',async req=>automation.preview(z.string().uuid().parse(req.params.id),req.body));
  app.post<{Params:{id:string}}>('/api/automation-rules/rules/:id/enable',async req=>automation.enable(z.string().uuid().parse(req.params.id),req.body));
  app.post<{Params:{id:string}}>('/api/automation-rules/rules/:id/disable',async req=>automation.disable(z.string().uuid().parse(req.params.id),req.body));
  app.post('/api/automation-rules/stop-all',async()=>automation.stopAll());
  app.post<{Params:{id:string}}>('/api/automation-rules/candidates/:id/dismiss',async req=>automation.dismiss(z.string().regex(/^[a-f0-9]{64}$/).parse(req.params.id),req.body));
  app.get('/api/source-observation/state',async()=>sourceObserver.state());
  app.post('/api/source-observation/sources',async req=>sourceObserver.create(req.body));
  app.patch<{Params:{id:string}}>('/api/source-observation/sources/:id',async req=>sourceObserver.mode(z.string().uuid().parse(req.params.id),req.body));
  app.post<{Params:{id:string}}>('/api/source-observation/sources/:id/check',async(req,reply)=>{const abort=new AbortController();reply.raw.on('close',()=>{if(!reply.raw.writableEnded)abort.abort();});return sourceObserver.check(z.string().uuid().parse(req.params.id),abort.signal);});
  app.post<{Params:{id:string}}>('/api/source-observation/sources/:id/stop',async req=>sourceObserver.stop(z.string().uuid().parse(req.params.id)));
  app.get<{Params:{id:string}}>('/api/source-observation/events/:id',async req=>sourceObserver.detail(z.string().regex(/^[a-f0-9]{64}$/).parse(req.params.id)));
  app.post<{Params:{id:string}}>('/api/source-observation/events/:id/dismiss',async req=>sourceObserver.dismiss(z.string().regex(/^[a-f0-9]{64}$/).parse(req.params.id),req.body));
  app.post<{Params:{id:string}}>('/api/source-observation/events/:id/handoff-preview',async(req,reply)=>{const abort=new AbortController();reply.raw.on('close',()=>{if(!reply.raw.writableEnded)abort.abort();});return sourceObserver.handoffPreview(z.string().regex(/^[a-f0-9]{64}$/).parse(req.params.id),req.body,abort.signal);});
  app.post<{Params:{id:string}}>('/api/source-observation/events/:id/handoff-confirm',async(req,reply)=>{const abort=new AbortController();reply.raw.on('close',()=>{if(!reply.raw.writableEnded)abort.abort();});return sourceObserver.confirm(z.string().regex(/^[a-f0-9]{64}$/).parse(req.params.id),req.body,abort.signal);});
  app.post('/api/workflow-planner/previews',async req=>workflowPlanner.preview(req.body));
  app.get('/api/workflow-planner/history',async()=>workflowPlanner.history());
  app.get<{Params:{id:string}}>('/api/workflow-planner/plans/:id',async req=>workflowPlanner.detail(z.string().uuid().parse(req.params.id)));
  app.post<{Params:{id:string}}>('/api/workflow-planner/plans/:id/generate',async(req,reply)=>{const abort=new AbortController();reply.raw.on('close',()=>{if(!reply.raw.writableEnded)abort.abort();});return workflowPlanner.generate(z.string().uuid().parse(req.params.id),req.body,abort.signal);});
  app.post<{Params:{id:string}}>('/api/workflow-planner/plans/:id/cancel',async req=>workflowPlanner.cancel(z.string().uuid().parse(req.params.id)));
  app.post<{Params:{id:string}}>('/api/workflow-planner/plans/:id/draft',async req=>workflowPlanner.draft(z.string().uuid().parse(req.params.id),req.body));
  app.get('/api/ai/state',async()=>ai.snapshot());
  app.get('/api/ai/teachers',async req=>{const query=z.object({archived:z.literal('1').optional()}).parse(req.query);return teachers.list(query.archived==='1');});
  app.post('/api/ai/teachers',async req=>teachers.create(req.body));
  app.put<{Params:{id:string}}>('/api/ai/teachers/:id',async req=>teachers.update(req.params.id,req.body));
  app.delete<{Params:{id:string}}>('/api/ai/teachers/:id',async req=>teachers.archive(req.params.id,req.body));
  app.post<{Params:{id:string}}>('/api/ai/teachers/:id/restore',async req=>teachers.restore(req.params.id,req.body));
  app.get('/api/ai/runs',async()=>gateway.runs());
  app.post('/api/ai/retrieval/search',async req=>ai.search(retrievalQuerySchema.parse(req.body)));
  app.post('/api/ai/retrieval/build',async()=>{if(!retrieval.status().building)void retrieval.build(buildController.signal).catch(()=>{});return retrieval.status();});
  app.post('/api/ai/previews',{bodyLimit:harnessTransportBytes},async req=>ai.preview(req.body));
  app.get<{Params:{id:string}}>('/api/ai/previews/:id',async req=>ai.previewById(req.params.id));
  app.post<{Params:{id:string}}>('/api/ai/previews/:id/revoke',async req=>ai.revoke(req.params.id,z.object({revision:z.number().int().nonnegative()}).parse(req.body).revision));
  app.post('/api/ai/revoke-all',async()=>{ai.revokeAll();return {revoked:true};});
  app.post('/api/ai/generate',async(req,reply)=>{const abort=new AbortController();reply.raw.on('close',()=>{if(!reply.raw.writableEnded)abort.abort();});return ai.generate(req.body,abort.signal);});
  app.post<{Params:{id:string}}>('/api/ai/requests/:id/cancel',async req=>ai.cancel(req.params.id));
  app.get<{Params:{id:string}}>('/api/ai/results/:id',async req=>ai.result(req.params.id));
  app.post<{Params:{id:string}}>('/api/ai/results/:id/plan/preview',async req=>ai.planPreview(req.params.id));
  app.post<{Params:{id:string}}>('/api/ai/results/:id/save-note',async req=>ai.saveAsNote(req.params.id,z.object({operationId:z.string().uuid()}).parse(req.body).operationId));
  app.put<{Params:{id:string}}>('/api/ai/providers/:id/budget',async req=>gateway.setBudget(req.params.id,req.body));
  app.put<{Params:{id:string}}>('/api/providers/:id',async req=>{const updated=modelSuppliers.updateLegacyModel(req.params.id,req.body);ai.revokeAll();return updated;});
  app.get('/api/learning/core/textbooks/search',async req=>{const q=z.object({q:z.string(),bookId:z.string().optional()}).parse(req.query);return core.library.search(q.q,q.bookId);});
  app.get<{Params:{id:string,page:string}}>('/api/learning/core/textbooks/:id/pages/:page',async req=>core.library.page(req.params.id,Number(req.params.page)));
  app.get<{Params:{id:string}}>('/api/learning/core/textbooks/:id/pdf',async(req,reply)=>{
    const full=core.library.stream(req.params.id);const range=req.headers.range;
    if(range){full.stream.destroy();const r=/^bytes=(\d+)-(\d*)$/.exec(range);if(!r||Number(r[1])>=full.size||(r[2]&&Number(r[2])<Number(r[1])))return reply.code(416).send();const start=Number(r[1]),end=r[2]?Math.min(Number(r[2]),full.size-1):full.size-1;return reply.code(206).type('application/pdf').headers({'Content-Range':`bytes ${start}-${end}/${full.size}`,'Accept-Ranges':'bytes','Content-Length':String(end-start+1)}).send(core.library.stream(req.params.id,start,end).stream);}
    return reply.type('application/pdf').headers({'Content-Length':String(full.size),'Accept-Ranges':'bytes'}).send(full.stream);
  });
  app.put('/api/learning/core/draft',async req=>core.saveDraft(req.body));
  app.post('/api/learning/core/attempts',async req=>core.submit(req.body));
  app.put<{Params:{id:string}}>('/api/learning/core/attempts/:id/assessment',async req=>core.assess(req.params.id,req.body));
  app.put<{Params:{id:string}}>('/api/learning/core/attempts/:id/review',async req=>core.review(req.params.id,req.body));
  app.put('/api/learning/core/reading',async req=>core.saveReading(req.body));
  app.post('/api/learning/core/plan/preview',async req=>core.previewPlan(req.body));
  app.post('/api/learning/core/plan/apply',async req=>core.applyPlan(req.body));
  app.post('/api/learning/core/exams',async req=>core.startExam(req.body));
  app.post<{Params:{id:string}}>('/api/learning/core/exams/:id/restart',async req=>core.restartRestoredExam(req.params.id,req.body));
  app.put<{Params:{id:string}}>('/api/learning/core/exams/:id',async req=>core.saveExam(req.params.id,req.body));
  app.post<{Params:{id:string}}>('/api/learning/core/exams/:id/submit',async req=>core.submitExam(req.params.id,req.body));
  app.post<{Params:{id:string}}>('/api/learning/core/exams/:id/grade',async req=>core.gradeExam(req.params.id));
  app.get('/api/learning/content',async()=>p2.snapshot());
  app.post('/api/learning/content/preview',{bodyLimit:2*1024*1024},async req=>p2.previewImport(req.body));
  app.post('/api/learning/content/import',{bodyLimit:2*1024*1024},async req=>p2.importPack(req.body));
  app.post('/api/learning/content/compare',async req=>p2.compareVersions(req.body));
  app.put('/api/learning/content/selection',async req=>p2.selectPack(req.body));
  app.put('/api/learning/content/progress',async req=>p2.saveProgress(req.body));
  app.post('/api/learning/content/export',async req=>p2.exportPack(req.body));
  app.get('/api/learning/sources',async()=>contentSources.snapshot());
  app.get('/api/learning/issuers',async()=>contentIssuers.snapshot());
  app.get('/api/learning/issuers/recovery/files',async()=>issuerRecovery.files());
  app.get<{Params:{id:string}}>('/api/learning/issuers/recovery/files/:id',async req=>issuerRecovery.download(req.params.id));
  app.post('/api/learning/issuers/recovery/export/preview',async req=>issuerRecovery.exportPreview(req.body));
  app.post('/api/learning/issuers/recovery/export',async req=>issuerRecovery.exportFile(req.body));
  app.post('/api/learning/issuers/recovery/restore/preview',{bodyLimit:issuerRecoveryFileLimit},async req=>issuerRecovery.restorePreview(req.body));
  app.post('/api/learning/issuers/recovery/restore',async req=>issuerRecovery.restore(req.body));
  app.post('/api/learning/issuers/create/preview',async req=>contentIssuers.createPreview(req.body));
  app.post('/api/learning/issuers/create',async req=>contentIssuers.create(req.body));
  app.post('/api/learning/issuers/collections/preview',{bodyLimit:10*1024*1024},async req=>contentIssuers.collectionPreview(req.body));
  app.post('/api/learning/issuers/collections/sign',{bodyLimit:10*1024*1024},async req=>contentIssuers.signCollection(req.body));
  app.post('/api/learning/issuers/withdrawals/preview',async req=>contentIssuers.withdrawalPreview(req.body));
  app.post('/api/learning/issuers/withdrawals/sign',async req=>contentIssuers.signWithdrawal(req.body));
  app.post('/api/learning/issuers/updates/preview',async req=>contentIssuers.updatePreview(req.body));
  app.post('/api/learning/issuers/updates/sign',async req=>contentIssuers.signUpdate(req.body));
  app.post('/api/learning/updates/preview',{bodyLimit:10*1024*1024},async req=>contentUpdates.preview(req.body));
  app.post('/api/learning/updates/import',{bodyLimit:10*1024*1024},async req=>contentUpdates.importUpdate(req.body));
  app.post('/api/learning/sources/preview',async req=>contentSources.previewCard(req.body,p2.snapshot().packs));
  app.post('/api/learning/sources/register',async req=>contentSources.register(req.body,()=>p2.snapshot().packs));
  app.put<{Params:{fingerprint:string}}>('/api/learning/sources/:fingerprint/active',async req=>contentSources.setActive(req.params.fingerprint,req.body));
  app.post('/api/learning/sources/collections/preview',{bodyLimit:10*1024*1024},async req=>signedCollections.preview(req.body));
  app.post('/api/learning/sources/collections/import',{bodyLimit:10*1024*1024},async req=>signedCollections.importCollection(req.body));
  app.post('/api/learning/sources/withdrawals/preview',{bodyLimit:512*1024},async req=>contentSources.previewWithdrawal(req.body,p2.snapshot().packs));
  app.post('/api/learning/sources/withdrawals/import',{bodyLimit:512*1024},async req=>contentSources.importWithdrawal(req.body));
  app.post('/api/learning/collections/export/preview',async req=>contentCollections.previewExport(req.body));
  app.post('/api/learning/collections/export',{bodyLimit:10*1024*1024},async req=>contentCollections.exportCollection(req.body));
  app.post('/api/learning/collections/preview',{bodyLimit:10*1024*1024},async req=>contentCollections.previewImport(req.body));
  app.post('/api/learning/collections/import',{bodyLimit:10*1024*1024},async req=>contentCollections.importCollection(req.body));
  app.post('/api/learning/enrollment/preview',async req=>p2.previewEnrollment(req.body));
  app.post('/api/learning/enrollment/confirm',async req=>p2.confirmEnrollment(req.body));
  app.post('/api/learning/enrollment/reset',async req=>p2.resetEnrollment(req.body));
  app.get('/api/study',async()=>studyHub.snapshot());
  app.post<{Params:{id:string}}>('/api/study/lessons/:id/open',async req=>studyHub.openLesson(req.params.id));
  app.patch<{Params:{id:string}}>('/api/study/lessons/:id',async req=>studyHub.updateProgress(req.params.id,req.body));
  app.post('/api/study/plan/preview',async req=>studyHub.previewPlan(req.body));
  app.post('/api/study/plan/apply',async req=>{
    z.object({fingerprint:z.string().length(64)}).parse(req.body);
    return studyHub.applyPlan(req.body);
  });
  app.put("/api/profile", async (req) => learning.saveProfile(req.body));
  app.post(
    "/api/import/preview",
    { bodyLimit: 10 * 1024 * 1024 },
    async (req) => backups.preview(req.body),
  );
  app.post("/api/import", { bodyLimit: 10 * 1024 * 1024 }, async (req) => store.transaction(()=>{
    const result=backups.restore(req.body);syncing.pauseForLocalRestore();noteSyncing.pauseForLocalRestore();return result;
  }));
  app.post('/api/import/confirm',{bodyLimit:10*1024*1024},async req=>{
    const {backup,fingerprint}=z.strictObject({backup:z.unknown(),fingerprint:z.string().length(64)}).parse(req.body);
    return store.transaction(()=>{const result=backups.restore(backup,fingerprint);syncing.pauseForLocalRestore();noteSyncing.pauseForLocalRestore();return result;});
  });
  app.post("/api/attempts", async (req) => {
    if (learning.profile().stage !== "professional")
      throw new Error("STAGE_CONTENT_UNAVAILABLE");
    return questions.submit(req.body);
  });
  app.post("/api/tasks", async (req) => learning.addTask(req.body));
  app.patch<{ Params: { id: string } }>("/api/tasks/:id", async (req) => {
    const { done } = z.object({ done: z.boolean() }).parse(req.body);
    learning.toggleTask(req.params.id, done);
    return { ok: true };
  });
  app.delete<{ Params: { id: string } }>("/api/tasks/:id", async (req) => {
    learning.deleteTask(req.params.id);
    return { ok: true };
  });
  app.post("/api/notes", async (req) => knowledge.save(req.body));
  app.put<{ Params: { id: string } }>("/api/notes/:id", async (req) =>
    knowledge.save(req.body, req.params.id),
  );
  app.delete<{ Params: { id: string } }>("/api/notes/:id", async (req) => {
    const {revision}=z.object({revision:z.number().int().positive()}).parse(req.body);
    knowledge.remove(req.params.id, revision);
    return { ok: true };
  });
  app.get('/api/account/status',async()=>account.status());
  app.get('/api/account/learning-profile',async req=>cloudProfile.overview(req.headers['x-account-id'] as string|undefined));
  app.post('/api/account/learning-profile/preview',async req=>cloudProfile.preview(req.body,req.headers['x-account-id'] as string|undefined));
  app.post('/api/account/learning-profile/confirm',async req=>cloudProfile.confirm(req.body,req.headers['x-account-id'] as string|undefined));
  app.post('/api/account/learning-profile/reconcile',async req=>cloudProfile.reconcile(req.body,req.headers['x-account-id'] as string|undefined));
  app.get('/api/account/learning-plan',async req=>cloudPlan.overview(req.headers['x-account-id'] as string|undefined));
  app.get('/api/account/learning-reading',async req=>cloudReading.overview(req.headers['x-account-id'] as string|undefined));
  app.get('/api/account/learning-history',async req=>cloudHistory.overview(req.headers['x-account-id'] as string|undefined));
  app.get('/api/account/exams',async req=>accountExams.overview(req.headers['x-account-id'] as string|undefined,req.query));
  app.post('/api/account/exams/preview',async req=>accountExams.preview(req.body,req.headers['x-account-id'] as string|undefined));
  app.post('/api/account/exams/confirm',async req=>accountExams.confirm(req.body,req.headers['x-account-id'] as string|undefined));
  app.post('/api/account/exams/command',async req=>accountExams.command(req.body,req.headers['x-account-id'] as string|undefined));
  app.post('/api/account/exams/refresh',async req=>accountExams.refresh(req.body,req.headers['x-account-id'] as string|undefined));
  app.post('/api/account/exams/reconcile',async req=>accountExams.reconcile(req.body,req.headers['x-account-id'] as string|undefined));
  app.post('/api/account/exams/retire',async req=>accountExams.retire(req.body,req.headers['x-account-id'] as string|undefined));
  app.post('/api/account/exams/cancel-preview',async req=>accountExams.cancelPreview(req.body,req.headers['x-account-id'] as string|undefined));
  app.post('/api/account/learning-history/preview',async req=>cloudHistory.preview(req.body,req.headers['x-account-id'] as string|undefined));
  app.post('/api/account/learning-history/confirm',async req=>cloudHistory.confirm(req.body,req.headers['x-account-id'] as string|undefined));
  app.post('/api/account/learning-history/reconcile',async req=>cloudHistory.reconcile(req.body,req.headers['x-account-id'] as string|undefined));
  app.post('/api/account/learning-history/cancel-preview',async req=>cloudHistory.cancel(req.body,req.headers['x-account-id'] as string|undefined));
  app.get('/api/account/sync',async req=>syncing.overview(req.headers['x-account-id'] as string|undefined));
  const governanceClient = (query: unknown) => z.object({ clientId: z.string().uuid() }).parse(query).clientId;
  app.get('/api/account/notifications/state',async req=>{const{clientId,...query}=z.object({clientId:z.string().uuid()}).passthrough().parse(req.query);return notifications.state(clientId,query,req.headers['x-account-id'] as string|undefined);});
  app.put<{Params:{id:string}}>('/api/account/notifications/:id/read',async req=>notifications.read(governanceClient(req.query),req.params.id,req.body,req.headers['x-account-id'] as string|undefined));
  app.get('/api/account/feedback/state',async req=>{const{clientId,...query}=z.object({clientId:z.string().uuid()}).passthrough().parse(req.query);return cloudFeedback.state(clientId,query,req.headers['x-account-id'] as string|undefined);});
  app.get('/api/account/feedback/projection-state',async req=>{const{clientId,ticketId,...query}=z.object({clientId:z.string().uuid(),ticketId:z.string().uuid()}).passthrough().parse(req.query);return cloudFeedback.projectionState(clientId,ticketId,query,req.headers['x-account-id'] as string|undefined);});
  app.get('/api/account/feedback/projection-options',async req=>{const{clientId,ticketId}=z.strictObject({clientId:z.string().uuid(),ticketId:z.string().uuid()}).parse(req.query);return cloudFeedback.projectionOptions(clientId,ticketId,req.headers['x-account-id'] as string|undefined);});
  app.post('/api/account/feedback/projection-preview',async req=>cloudFeedback.projectionPreview(governanceClient(req.query),req.body,req.headers['x-account-id'] as string|undefined));
  app.get<{Params:{id:string}}>('/api/account/feedback/tickets/:id',async req=>{const{clientId,...query}=z.object({clientId:z.string().uuid()}).passthrough().parse(req.query);return cloudFeedback.detail(clientId,req.params.id,query,req.headers['x-account-id'] as string|undefined);});
  app.get('/api/account/feedback/local-sources',async req=>cloudFeedback.localSources(governanceClient(req.query),req.headers['x-account-id'] as string|undefined));
  app.post('/api/account/feedback/local-draft',async req=>cloudFeedback.localDraft(governanceClient(req.query),req.body,req.headers['x-account-id'] as string|undefined));
  app.post('/api/account/feedback/preview',async req=>cloudFeedback.preview(governanceClient(req.query),req.body,req.headers['x-account-id'] as string|undefined));
  app.post('/api/account/feedback/confirm',async req=>cloudFeedback.confirm(governanceClient(req.query),req.body,req.headers['x-account-id'] as string|undefined));
  app.post('/api/account/feedback/command',async req=>cloudFeedback.command(governanceClient(req.query),req.body,req.headers['x-account-id'] as string|undefined));
  app.post('/api/account/feedback/reconcile',async req=>cloudFeedback.reconcile(governanceClient(req.query),req.body,req.headers['x-account-id'] as string|undefined));
  app.post('/api/account/feedback/received',async req=>cloudFeedback.received(governanceClient(req.query),req.body,req.headers['x-account-id'] as string|undefined));
  app.post('/api/account/feedback/retire',async req=>cloudFeedback.retire(governanceClient(req.query),req.body,req.headers['x-account-id'] as string|undefined));
  app.get('/api/account/governance/state', async req => governance.state(governanceClient(req.query), req.headers['x-account-id'] as string | undefined));
  app.post('/api/account/governance/reauth', async req => governance.reauthenticate(governanceClient(req.query), req.body, req.headers['x-account-id'] as string | undefined));
  app.post('/api/account/governance/close', async req => governance.close(governanceClient(req.query), req.headers['x-account-id'] as string | undefined));
  app.post('/api/account/governance/password', async req => governance.password(governanceClient(req.query), req.body, req.headers['x-account-id'] as string | undefined));
  app.post('/api/account/governance/roles', async req => governance.role(governanceClient(req.query), req.body, req.headers['x-account-id'] as string | undefined));
  app.get<{ Params: { id: string } }>('/api/account/governance/accounts/:id', async req => governance.account(governanceClient(req.query), req.params.id, req.headers['x-account-id'] as string | undefined));
  app.get<{ Params: { id: string } }>('/api/account/governance/operations/:id', async req => governance.receipt(governanceClient(req.query), req.params.id, req.headers['x-account-id'] as string | undefined));
  app.get('/api/account/governance/audit', async req => {
    const { clientId, ...query } = z.object({ clientId: z.string().uuid() }).passthrough().parse(req.query);
    return governance.audit(clientId, query, req.headers['x-account-id'] as string | undefined);
  });
  app.get('/api/account/note-sync',async req=>noteSyncing.overview(req.headers['x-account-id'] as string|undefined));
  app.post('/api/account/note-sync/preview',async req=>noteSyncing.preview(req.body,req.headers['x-account-id'] as string|undefined));
  app.post('/api/account/note-sync/enable',async req=>noteSyncing.enable(req.body,req.headers['x-account-id'] as string|undefined));
  app.post('/api/account/note-sync/disable',async req=>noteSyncing.disable(req.body,req.headers['x-account-id'] as string|undefined));
  app.post('/api/account/note-sync/reconcile',async req=>noteSyncing.reconcile(req.body,req.headers['x-account-id'] as string|undefined));
  app.post('/api/account/note-sync/retire',async req=>noteSyncing.retire(req.body,req.headers['x-account-id'] as string|undefined));
  app.post('/api/account/note-sync/check',async req=>{account.syncIdentity(req.headers['x-account-id'] as string|undefined);await noteSyncing.tick();return noteSyncing.overview(req.headers['x-account-id'] as string|undefined);});
  app.post('/api/account/sync/preview',async req=>syncing.previewEnable(req.body,req.headers['x-account-id'] as string|undefined));
  app.post('/api/account/sync/enable',async req=>syncing.enable(req.body,req.headers['x-account-id'] as string|undefined));
  app.post('/api/account/sync/cancel-preview',async req=>syncing.cancelPreview(req.body,req.headers['x-account-id'] as string|undefined));
  app.post('/api/account/sync/disable',async req=>syncing.disable(req.body,req.headers['x-account-id'] as string|undefined));
  app.post('/api/account/sync/check',async req=>{account.syncIdentity(req.headers['x-account-id'] as string|undefined);await syncing.tick();return syncing.overview(req.headers['x-account-id'] as string|undefined);});
  app.post('/api/account/recovery/retire',async req=>{
    const value=z.strictObject({domain:z.enum(['profile','plan','reading','history','note-write','note-transfer','exam']),operationId:z.string().uuid(),confirmUnknown:z.literal(true)}).parse(req.body);
    const owner=req.headers['x-account-id'] as string|undefined;
    if(value.domain==='exam')return accountExams.retire({operationId:value.operationId,confirmUnknown:true},owner);
    if(value.domain==='note-write')return account.retireNoteWrite({operationId:value.operationId,confirmUnknown:true},owner);
    if(value.domain==='note-transfer')return account.retireNoteTransfer({operationId:value.operationId,confirmUnknown:true},owner);
    return {profile:cloudProfile,plan:cloudPlan,reading:cloudReading,history:cloudHistory}[value.domain].retireRecoveredRequest({operationId:value.operationId,confirmUnknown:true},owner);
  });
  app.post('/api/account/learning-reading/preview',async req=>cloudReading.preview(req.body,req.headers['x-account-id'] as string|undefined));
  app.post('/api/account/learning-reading/confirm',async req=>cloudReading.confirm(req.body,req.headers['x-account-id'] as string|undefined));
  app.post('/api/account/learning-reading/reconcile',async req=>cloudReading.reconcile(req.body,req.headers['x-account-id'] as string|undefined));
  app.post('/api/account/learning-reading/cancel-preview',async req=>cloudReading.cancel(req.body,req.headers['x-account-id'] as string|undefined));
  app.post('/api/account/learning-plan/preview',async req=>cloudPlan.preview(req.body,req.headers['x-account-id'] as string|undefined));
  app.post('/api/account/learning-plan/confirm',async req=>cloudPlan.confirm(req.body,req.headers['x-account-id'] as string|undefined));
  app.post('/api/account/learning-plan/reconcile',async req=>cloudPlan.reconcile(req.body,req.headers['x-account-id'] as string|undefined));
  app.post('/api/account/learning-plan/cancel-preview',async req=>cloudPlan.cancel(req.body,req.headers['x-account-id'] as string|undefined));
  app.get('/api/account/connection',async()=>account.connection());
  app.put('/api/account/connection',async(req,reply)=>{const result=await account.configure(req.body);reply.header('Set-Cookie','duli_hub=; HttpOnly; SameSite=Strict; Path=/api/v2/hub; Max-Age=0');return result;});
  app.post('/api/account/register',async (req,reply)=>{const r=await account.register(req.body);reply.header('Set-Cookie','duli_hub='+r.hubSession+'; HttpOnly; SameSite=Strict; Path=/api/v2/hub');return {user:r.user};});
  app.post('/api/account/login',async (req,reply)=>{const r=await account.login(req.body);reply.header('Set-Cookie','duli_hub='+r.hubSession+'; HttpOnly; SameSite=Strict; Path=/api/v2/hub');return {user:r.user};});
  app.post('/api/account/logout',async req=>account.logout(req.headers['x-account-id'] as string | undefined));
  app.get('/api/account/sessions',async req=>account.sessions(req.headers['x-account-id'] as string | undefined));
  app.delete<{Params:{id:string}}>('/api/account/sessions/:id',async req=>account.revoke(req.params.id,req.headers['x-account-id'] as string | undefined));
  app.get('/api/account/notes',async req=>account.notes(req.headers['x-account-id'] as string | undefined));
  app.get('/api/account/note-writes',async req=>account.noteWriteOverview(req.headers['x-account-id'] as string | undefined));
  app.post('/api/account/note-writes',async req=>account.writeNote(req.body,req.headers['x-account-id'] as string | undefined));
  app.post('/api/account/note-writes/reconcile',async req=>account.reconcileNoteWrite(req.body,req.headers['x-account-id'] as string | undefined));
  app.post('/api/account/note-writes/acknowledge',async req=>account.acknowledgeNoteWrite(req.body,req.headers['x-account-id'] as string | undefined));
  app.get('/api/account/notes-page',async req=>account.notePage(req.query,req.headers['x-account-id'] as string | undefined));
  app.get('/api/account/note-transfers',async req=>account.notePending(req.headers['x-account-id'] as string | undefined));
  app.post('/api/account/note-transfers/preview',async req=>account.previewNote(req.body,req.headers['x-account-id'] as string | undefined));
  app.post('/api/account/note-transfers/confirm',async req=>account.confirmNote(req.body,req.headers['x-account-id'] as string | undefined));
  app.post('/api/account/note-transfers/cancel',async req=>account.cancelNote(req.body,req.headers['x-account-id'] as string | undefined));
  app.post('/api/account/note-transfers/reconcile',async req=>account.reconcileNote(req.body,req.headers['x-account-id'] as string | undefined));
  app.post('/api/account/notes',async req=>account.createNote(req.body,req.headers['x-account-id'] as string | undefined));
  app.put<{Params:{id:string}}>('/api/account/notes/:id',async req=>account.updateNote(req.params.id,req.body,req.headers['x-account-id'] as string | undefined));
  app.delete<{Params:{id:string}}>('/api/account/notes/:id',async req=>account.removeNote(req.params.id,req.body,req.headers['x-account-id'] as string | undefined));
  app.post('/api/account/import-note',async req=>account.importNote(req.body,req.headers['x-account-id'] as string | undefined));
  app.post('/api/account/export-note',async req=>account.exportNote(req.body,req.headers['x-account-id'] as string | undefined));
  app.get('/api/model-suppliers',()=>modelSuppliers.snapshot());
  app.post('/api/model-suppliers',req=>modelSuppliers.create(req.body));
  app.put<{Params:{id:string}}>('/api/model-suppliers/:id',req=>{const value=modelSuppliers.update(req.params.id,req.body);ai.revokeAll();return value;});
  app.delete<{Params:{id:string}}>('/api/model-suppliers/:id',req=>{const value=modelSuppliers.remove(req.params.id,req.body);ai.revokeAll();return value;});
  app.post<{Params:{id:string}}>('/api/model-suppliers/:id/models',req=>modelSuppliers.addModels(req.params.id,req.body));
  app.post<{Params:{id:string}}>('/api/model-suppliers/:id/models/manual',req=>modelSuppliers.saveModel(req.params.id,null,req.body));
  app.put<{Params:{id:string;modelId:string}}>('/api/model-suppliers/:id/models/:modelId',req=>{const value=modelSuppliers.saveModel(req.params.id,req.params.modelId,req.body);ai.revokeAll();return value;});
  app.delete<{Params:{id:string;modelId:string}}>('/api/model-suppliers/:id/models/:modelId',req=>{const value=modelSuppliers.removeModel(req.params.id,req.params.modelId,req.body);ai.revokeAll();return value;});
  app.post<{Params:{id:string}}>('/api/model-suppliers/:id/discover',async(req,reply)=>{
    const controller=new AbortController();
    reply.raw.once('close',()=>{if(!reply.raw.writableEnded)controller.abort();});
    return modelSuppliers.discover(req.params.id,req.body,controller.signal);
  });
  app.post("/api/providers", async (req) => store.transaction(()=>{const provider=gateway.save(req.body);return modelSuppliers.adopt(provider.id).models.find(model=>model.id===provider.id)!;}));
  app.delete<{ Params: { id: string } }>("/api/providers/:id", async (req) => {
    modelSuppliers.removeLegacyModel(req.params.id);
    ai.revokeAll();
    return { ok: true };
  });
  app.post<{ Params: { id: string } }>(
    "/api/providers/:id/test",
    async (req, reply) => {
      const {operationId}=z.object({operationId:z.string().uuid()}).parse(req.body);
      const abort = new AbortController();
      reply.raw.on("close", () => {
        if (!reply.raw.writableEnded) abort.abort();
      });
      return gateway.generate(
        req.params.id,
        "这是接口连通性测试，请只回答：连接成功。",
        abort.signal,
        {operationId},
      );
    },
  );
  app.post("/api/tutor", {bodyLimit:harnessTransportBytes}, async (req, reply) => {
    const data = z
      .object({
        prompt: z.string().trim().min(1),
        providerId: z.string().max(100).optional(),
        operationId:z.string().uuid().optional(),
        questionId: z.string().max(80).optional(),
        mentor: z.enum(["concept", "socratic", "reviewer"]),
      })
      .parse(req.body);
    if (!data.providerId) {
      const q = data.questionId ? getQuestion(data.questionId) : undefined;
      const intro =
        data.mentor === "socratic"
          ? "先试着回答三个问题：题干给了什么条件？要求求什么？你准备用哪条关系连接它们？"
          : data.mentor === "reviewer"
            ? "复盘可以分成条件、方法、计算和结论四步。找出最早偏离题设的一步，再做一道变式。"
            : "把概念变成一个明确的关系，先核对适用条件，再代入题干给出的数字。";
      return {
        text:
          intro +
          (q
            ? `\n\n当前演示题参考解析：\n${q.explanation}`
            : "\n\n这是离线引导卡，不是模型生成的回答。配置外部模型后，可以进行自由提问。"),
        provider: "离线引导卡",
        model: "规则模板",
        verified: false,
        offline: true,
      };
    }
    if(!data.operationId)throw Error('OPERATION_ID_REQUIRED');
    const abort = new AbortController();
    reply.raw.on("close", () => {
      if (!reply.raw.writableEnded) abort.abort();
    });
    const roles = {
      concept: "用清晰的概念与例子解释。",
      socratic: "优先用问题引导，不立即给出完整解答。",
      reviewer: "检查用户思路的条件、方法与结论，指出需要核实的地方。",
    };
    // The initial version sends only this prompt; private notes are not appended.
    return gateway.generate(
      data.providerId,
      `${roles[data.mentor]}\n用户问题：${data.prompt}`,
      abort.signal,
      {operationId:data.operationId},
    );
  });
  registerCaseSimAndFriendsRoutes(app, store, account);
  localAssets=registerLocalHub(app,options.dataPath,options.vaultKey,{desktop:!!options.desktopToken,runtime:options.taskRuntime});
  mountAssetProxy(app,account.hubSession,accountOrigin);
  if (options.staticDir && existsSync(options.staticDir)) {
    await app.register(fastifyStatic, { root: resolve(options.staticDir) });
    app.setNotFoundHandler((req, reply) =>
      req.url.startsWith("/api/")
        ? reply.code(404).send({ error: "NOT_FOUND", message: "接口不存在。" })
        : reply.sendFile("index.html"),
    );
  }
  app.addHook("onClose", async () => {await dli.close();await wiki.close();issuerRecovery.close();programUpdates.close();buildController.abort();extensions.close();await syncing.close();await noteSyncing.close();governance.closeLocal();cloudFeedback.closeLocal();founder.close();await codeWorkspaces.close();await originalWrites.close();await repairs.close();reviewCenter.close();learningBridge.close();contentWorkshop.close();await sourceObserver.close();automation.close();await workflowPlanner.close();await bridge.close();await harness.close();await readTools.close();await ai.close();gateway.close();core.close();store.close();});
  app.addHook('onReady', () => dli.start());
  return Object.assign(app,{nativeProtectedSession:()=>account.nativeSession(),nativeAccountOrigin:accountOrigin});
}
