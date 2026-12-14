import {
  app,
  BrowserWindow,
  Menu,
  dialog,
  session,
  shell,
  type MenuItemConstructorOptions,
} from "electron";
import { join, resolve, dirname } from "node:path";
import {
  existsSync,
  mkdirSync,
  readFileSync,
  writeFileSync,
  statSync,
  renameSync,
  realpathSync,
} from "node:fs";
import { randomBytes, randomUUID, timingSafeEqual } from "node:crypto";
import { createApp } from "../server/app.js";
import { loadVaultKey } from "../server/vault.js";
import { migrateLegacy } from "./migrate.js";
import {NativeProtectedLauncher} from './protected-runtime';
import {nativeProgramUpdates} from './program-update';
import {desktopPlanPorts} from './chatgpt-plan';
import {installDesktopCli} from './dli-install';
import type {ProgramTrust} from '../shared/program-update';
import {spawn} from 'node:child_process';

declare const __DULI_WRITEBACK_SHA__:string;
declare const __DULI_CLI_SHA256__:string;
declare const __DULI_UPDATE_TRUST__:ProgramTrust;
declare const __DULI_UPDATE_HELPER_SHA__:string;
let writebackPicking=false;
function argument(name: string) {
  const prefix = name + "=";
  return process.argv.find((a) => a.startsWith(prefix))?.slice(prefix.length);
}
const selfTest = process.argv.includes("--self-test");
const reportPath = argument("--report");
const screenshotPath = argument("--screenshot");
const explicitData = argument("--data-dir");
const legacyDir = argument("--legacy-data-dir");
const appRoot = app.isPackaged ? app.getAppPath() : resolve(__dirname, "..");
app.setName("独砺");
app.setPath(
  "userData",
  explicitData
    ? resolve(explicitData)
    : join(app.getPath("appData"), "ZhihengCPA"),
);
const dataDir = join(app.getPath("userData"), "data");
let window: BrowserWindow | null = null;
let service: Awaited<ReturnType<typeof createApp>> | null = null;
let origin = "";
let token = "";
let quitting = false;
let operationActive = false;
let protectedLauncher:NativeProtectedLauncher|undefined;

if (!app.requestSingleInstanceLock()) {
  app.quit();
} else {
  app.on("second-instance", () => {
    if (window) {
      if (window.isMinimized()) window.restore();
      window.show();
      window.focus();
    }
  });
  app.on("window-all-closed", () => app.quit());
  app.on("before-quit", (event) => {
    if (quitting) return;
    event.preventDefault();
    quitting = true;
    void Promise.race([
      Promise.all([service?.close(),protectedLauncher?.close()]),
      new Promise<void>((resolve) => setTimeout(resolve, 4000)),
    ]).finally(() => app.exit(0));
  });
  app
    .whenReady()
    .then(start)
    .catch((error) => {
      if (reportPath) {
        mkdirSync(dirname(resolve(reportPath)), { recursive: true });
        writeFileSync(
          reportPath,
          JSON.stringify(
            { ok: false, error: String(error?.message ?? error) },
            null,
            2,
          ),
        );
      }
      if (!selfTest)
        dialog.showErrorBox(
          "独砺 启动失败",
          "应用未能打开本地数据。你的原有文件不会被覆盖。\n\n" +
            String(error?.message ?? error),
        );
      app.exit(1);
    });
}

async function localRequest(
  path: string,
  method: "GET" | "POST" | "PATCH" = "GET",
  payload?: unknown,
) {
  if (!service) throw new Error("SERVICE_NOT_READY");
  const response = await service.inject({
    method,
    url: path,
    headers: {
      host: new URL(origin).host,
      origin,
      "x-desktop-session": token,
      "content-type": "application/json",
    },
    payload: payload === undefined ? undefined : JSON.stringify(payload),
  });
  const value = response.json();
  if (response.statusCode >= 400)
    throw new Error(value.message ?? value.error ?? "操作未完成");
  return value;
}
async function perform(operation: () => Promise<void>) {
  if (operationActive || !window) return;
  operationActive = true;
  try {
    await operation();
  } catch (error) {
    await dialog.showMessageBox(window, {
      type: "error",
      title: "操作未完成",
      message: String((error as Error).message),
      buttons: ["知道了"],
    });
  } finally {
    operationActive = false;
  }
}
async function exportBackup() {
  const result = await dialog.showSaveDialog(window!, {
    title: "导出学习备份（不包含模型密钥）",
    defaultPath: `独砺学习备份-${new Date().toISOString().slice(0, 10)}.json`,
    filters: [{ name: "独砺 学习备份", extensions: ["json"] }],
  });
  if (result.canceled || !result.filePath) return;
  const data = await localRequest("/api/export");
  const temp = result.filePath + "." + randomUUID() + ".tmp";
  try {
    writeFileSync(temp, JSON.stringify(data, null, 2), {
      encoding: "utf8",
      flag: "wx",
    });
    renameSync(temp, result.filePath);
  } catch (error) {
    throw new Error("无法保存备份，请选择可写入的位置。");
  }
  await dialog.showMessageBox(window!, {
    type: "info",
    title: "备份已保存",
    message: "学习记录、计划、笔记、教材阅读笔记、版本作答、模考答卷和学习建档已导出。",
    detail: "学习备份 v4 须用独砺0.8.0或更新版本恢复。模型密钥、私人 AI 对话、插件配置和教材原文件需单独保管，换电脑前请一并检查。",
    buttons: ["完成"],
  });
}
async function restoreBackup() {
  const result = await dialog.showOpenDialog(window!, {
    title: "恢复学习备份",
    properties: ["openFile"],
    filters: [{ name: "独砺 学习备份", extensions: ["json"] }],
  });
  if (result.canceled || !result.filePaths[0]) return;
  if (statSync(result.filePaths[0]).size > 10 * 1024 * 1024)
    throw new Error("当前支持不超过 10 MB 的 JSON 学习备份。");
  let payload: unknown;
  try {
    payload = JSON.parse(readFileSync(result.filePaths[0], "utf8"));
  } catch {
    throw new Error("该文件不是有效的 JSON 学习备份。");
  }
  const preview = await localRequest("/api/import/preview", "POST", payload);
  const confirm = await dialog.showMessageBox(window!, {
    type: "question",
    title: "合并学习备份",
    message: `将新增 ${preview.added.attempts} 条作答、${preview.added.tasks} 项计划和 ${preview.added.notes} 条笔记。`,
    detail: `已有 ${preview.existingKept} 条同标识记录会保留当前版本。${preview.profileKept ? '当前已完成的学习建档及基础档案保留。' : `基础档案将使用备份中的“${preview.displayName}”。`}${preview.p2Notice ?? ''}${preview.coreNotice ?? ''}模型密钥不会导入。界面会刷新，请先保存未完成的编辑。`,
    buttons: ["取消", "合并并恢复"],
    defaultId: 0,
    cancelId: 0,
  });
  if (confirm.response !== 1) return;
  await localRequest("/api/import/confirm", "POST", {backup:payload,fingerprint:preview.fingerprint});
  window?.webContents.reload();
}
function menu() {
  const template: MenuItemConstructorOptions[] = [
    {
      label: "文件",
      submenu: [
        {
          label: "导出学习备份…",
          accelerator: "CmdOrCtrl+Shift+S",
          click: () => void perform(exportBackup),
        },
        { label: "恢复学习备份…", click: () => void perform(restoreBackup) },
        {label:'打开受保护文件…',click:()=>void perform(async()=>{
          const choice=await dialog.showOpenDialog(window!,{title:'打开受保护文件',properties:['openFile'],filters:[{name:'独砺受保护资产',extensions:['duli']}]});
          if(!choice.canceled&&choice.filePaths[0])await protectedLauncher!.importPackage(choice.filePaths[0]);
        })},
        { type: "separator" },
        { label: "打开数据文件夹", click: () => void shell.openPath(dataDir) },
        { type: "separator" },
        {
          label: "退出独砺",
          accelerator: "Alt+F4",
          click: () => app.quit(),
        },
      ],
    },
    {
      label: "编辑",
      submenu: [
        { role: "undo", label: "撤销" },
        { role: "redo", label: "重做" },
        { type: "separator" },
        { role: "cut", label: "剪切" },
        { role: "copy", label: "复制" },
        { role: "paste", label: "粘贴" },
        { role: "selectAll", label: "全选" },
      ],
    },
    {
      label: "视图",
      submenu: [
        { role: "reload", label: "刷新工作区" },
        { role: "resetZoom", label: "实际大小" },
        { role: "zoomIn", label: "放大" },
        { role: "zoomOut", label: "缩小" },
        { role: "togglefullscreen", label: "全屏" },
      ],
    },
    {
      label: "帮助",
      submenu: [
        {
          label: "关于独砺",
          click: () =>
            void dialog.showMessageBox(window!, {
              type: "info",
              title: "关于独砺",
              message: `独砺 DULI ${app.getVersion()}`,
              detail:
                "中国注册会计师个人学习桌面应用\n本地保存 · 独立运行 · 自定义模型接入\n\n打开“帮助与维护 → 版本与支持”查看备份、更新和内测范围。\n题目来源与专业审核情况以各资料包说明为准。",
              buttons: ["关闭"],
            }),
        },
      ],
    },
  ];
  Menu.setApplicationMenu(Menu.buildFromTemplate(template));
}
async function start() {
  app.setAppUserModelId("cn.zhiheng.cpa");
  if (legacyDir) await migrateLegacy(legacyDir, dataDir);
  mkdirSync(dataDir, { recursive: true });
  token = randomBytes(32).toString("hex");
  const accountNetwork = session.fromPartition('duli-account-' + randomUUID());
  const mainVault=loadVaultKey(dataDir);
  const canonicalWritebackProfile=realpathSync.native(app.getPath('userData')).toLowerCase()===resolve(app.getPath('userData')).toLowerCase();
  mkdirSync(join(dataDir,'writeback-backups'),{recursive:true});
  service = await createApp({
    ...(app.isPackaged?{
      privateRuntimeDirectory:join(process.resourcesPath,'private-runtime','weknora-lite-0.9.0'),
      personalEmbeddingDir:join(process.resourcesPath,'bge-m3'),
    }:{}),
    privateRuntimeLauncher: app.isPackaged ? join(process.resourcesPath,'private-runtime','launch.mjs') :
      resolve(appRoot,'../../services/knowledge/private-runtime/launch.mjs'),
    runtimeInfo:{version:app.getVersion(),packaged:app.isPackaged},
    ...(process.platform==='win32'&&app.isPackaged?{programUpdates:nativeProgramUpdates({
      root:join(dataDir,'program-updates'),trust:__DULI_UPDATE_TRUST__,
      helperPath:app.isPackaged?join(process.resourcesPath,'program-update/Duli.ProgramUpdate.exe'):join(appRoot,'.desktop/program-update/Duli.ProgramUpdate.exe'),
      helperHash:__DULI_UPDATE_HELPER_SHA__,window:()=>window,selfTest,
      ...(selfTest&&explicitData&&argument('--update-installer')?{testInstaller:argument('--update-installer')}:{}),
      shutdown:async()=>{quitting=true;await Promise.all([service?.close(),protectedLauncher?.close()]);},
    })}:{}),
    dataPath: join(dataDir, "study.db"),
    vaultKey: mainVault,
    projectWorkspace:{defaultRoot:join(dataDir,'workspaces'),pickDirectory:async()=>{
      if(!window||quitting)return null;
      const result=await dialog.showOpenDialog(window,{title:'选择项目工作区',properties:['openDirectory','createDirectory']});
      return !quitting&&!result.canceled?result.filePaths[0]??null:null;
    }},
    // start() only runs after acquiring Electron's per-userData single-instance lock.
    codeExecution:{componentDir:app.isPackaged?join(process.resourcesPath,'code-component'):join(appRoot,'code-component'),supervisorPath:app.isPackaged?join(process.resourcesPath,'code-host/supervisor.cjs'):join(appRoot,'.desktop/code-host/supervisor.cjs'),processAdapterPath:app.isPackaged?join(process.resourcesPath,'scheduler-security/windows-process.exe'):join(appRoot,'.desktop/scheduler-security/windows-process.exe'),exclusiveDesktopOwner:canonicalWritebackProfile},
    originalWriteback:canonicalWritebackProfile?{exclusiveDesktopOwner:true,
      helperPath:app.isPackaged?join(process.resourcesPath,'writeback-helper/Duli.Writeback.exe'):join(appRoot,'.desktop/writeback-helper/Duli.Writeback.exe'),
      helperHash:typeof __DULI_WRITEBACK_SHA__==='string'?__DULI_WRITEBACK_SHA__:'',
      backupDir:join(dataDir,'writeback-backups'),
      denyRoots:[...new Set([dataDir,app.isPackaged?dirname(process.execPath):appRoot].flatMap(path=>[resolve(path),realpathSync.native(path)]))],
      keyPersistent:()=>{if(process.env.CPA_VAULT_KEY||!existsSync(join(dataDir,'vault.dpapi')))return false;const fresh=loadVaultKey(dataDir);try{return timingSafeEqual(fresh,mainVault);}finally{fresh.fill(0);}},
      available:()=>process.platform==='win32'&&!process.env.CPA_VAULT_KEY&&existsSync(join(dataDir,'vault.dpapi')),
      pickFile:async()=>{if(!window||quitting)return null;if(writebackPicking)throw Error('WRITEBACK_PICKER_BUSY');writebackPicking=true;try{const r=await dialog.showOpenDialog(window,{title:'选择要核对的 JSON 原件',properties:['openFile'],filters:[{name:'JSON 文件',extensions:['json']}]});return !quitting&&!r.canceled?r.filePaths[0]??null:null;}finally{writebackPicking=false;}}
    }:undefined,
    port: 0,
    staticDir: join(appRoot, "dist"),
    desktopToken: token,
    chatGptPlan: desktopPlanPorts(app.getPath('userData')),
    dliExecutablePath: app.isPackaged ? await installDesktopCli(app.getPath('userData'),join(process.resourcesPath,'dli','dli.exe'),__DULI_CLI_SHA256__)
      : join(appRoot, '.desktop', 'dli', 'dli.exe'),
    wikiLayaScript:app.isPackaged?join(process.resourcesPath,'wiki','wiki-laya.py'):join(appRoot,'desktop','wiki-laya.py'),
    classroomLauncherPath:app.isPackaged?join(process.resourcesPath,'classroom','classroom-engine.py'):join(appRoot,'desktop','classroom-engine.py'),
    embeddingModelDir:app.isPackaged?join(process.resourcesPath,'embedding-model'):resolve(appRoot,'../../assets/models/bge-small-zh-v1.5'),
    embeddingRuntimeDir:app.isPackaged?join(process.resourcesPath,'embedding-runtime'):join(appRoot,'.desktop/embedding-runtime'),
    harnessComponentDir:app.isPackaged?join(process.resourcesPath,'harness-component'):join(appRoot,'harness-component'),
    bridgeClientPath:app.isPackaged?join(process.resourcesPath,'developer-bridge/client.cjs'):join(appRoot,'.desktop/developer-bridge/client.cjs'),
    harnessSupervisorPath:app.isPackaged?join(process.resourcesPath,'harness-host/supervisor.cjs'):join(appRoot,'.desktop/harness-host/supervisor.cjs'),
    taskRuntime: {
      workerPath: app.isPackaged ? join(process.resourcesPath,"scheduler-security","worker.mjs") : join(appRoot,".desktop","scheduler-security","worker.mjs"),
      processScript: app.isPackaged ? join(process.resourcesPath,"scheduler-security","windows-process.exe") : join(appRoot,".desktop","scheduler-security","windows-process.exe"),
    },
    accountBaseUrl: process.env.CPA_ACCOUNT_PORT ? `http://127.0.0.1:${process.env.CPA_ACCOUNT_PORT}` : undefined,
    accountTransport: (input, init) => accountNetwork.fetch(typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url, { ...init, credentials: 'omit' }),
  });
  const protectedDirectory = app.isPackaged ? join(process.resourcesPath,"protected-runtime") : join(appRoot,".desktop","protected-runtime");
  protectedLauncher=new NativeProtectedLauncher(dataDir,loadVaultKey(dataDir),argument('--protected-runtime')??join(protectedDirectory,'Duli.ProtectedRuntime.exe'),service.nativeAccountOrigin,()=>service?.nativeProtectedSession(),process.argv.includes('--allow-protected-test'),message=>{if(window&&!quitting)void dialog.showMessageBox(window,{type:'info',title:'独砺 · 受保护资料',message,buttons:['知道了']});});
  origin = await service.listen({ host: "127.0.0.1", port: 0 });
  const appSession = session.fromPartition("zhiheng-desktop");
  appSession.setPermissionRequestHandler((_contents, _permission, callback) =>
    callback(false),
  );
  appSession.setPermissionCheckHandler(() => false);
  appSession.webRequest.onBeforeSendHeaders(
    { urls: [origin + "/*"] },
    (details, callback) =>
      callback({
        requestHeaders: {
          ...details.requestHeaders,
          "X-Desktop-Session": token,
        },
      }),
  );
  appSession.on("will-download", (_event, item) => {
    item.setSaveDialogOptions({ title: "保存导出文件" });
  });
  window = new BrowserWindow({
    width: 1380,
    height: 930,
    minWidth: 760,
    minHeight: 620,
    show: false,
    backgroundColor: "#151a1d",
    titleBarStyle: "hidden",
    titleBarOverlay: {color:"#151a1d",symbolColor:"#d8e1e4",height:38},
    autoHideMenuBar: true,
    title: "独砺",
    icon: join(appRoot, "assets", "duli-six.png"),
    webPreferences: {
      session: appSession,
      nodeIntegration: false,
      contextIsolation: true,
      sandbox: true,
      webSecurity: true,
      spellcheck: false,
      webviewTag: false,
    },
  });
  window.webContents.setWindowOpenHandler(({ url }) => {
    try {
      const target = new URL(url);
      if(target.protocol==='duli-protected:'&&protectedLauncher){
        const parts=target.pathname.split('/').filter(Boolean);
        if(target.hostname==='open'&&parts.length===1)void perform(()=>protectedLauncher!.open(parts[0]).then(()=>{}));
        if(target.hostname==='revoke'&&parts.length===1)void perform(async()=>{
          const choice=await dialog.showMessageBox(window!,{type:'warning',title:'撤销受保护交付',message:'撤销后，所有受保护副本及恢复副本都必须重新核权，当前查看窗口将关闭。',buttons:['取消','确认撤权'],defaultId:0,cancelId:0});
          if(choice.response===1)await protectedLauncher!.revoke(parts[0]);
        });
        if(target.hostname==='create'&&parts.length===2)void perform(async()=>{
          const expectedCookie=service?.nativeProtectedSession()?.cookie;
          if(!expectedCookie)throw Error('请先登录账号服务。');
          const choice=await dialog.showOpenDialog(window!,{title:'选择此云端固定版本对应的本机原文件',properties:['openFile'],filters:[{name:'受保护阅读格式',extensions:['pdf','docx','pptx','xlsx','png','jpg','jpeg','webp','txt','md','csv','zip']}]});
          if(choice.canceled||!choice.filePaths[0])return;
          const source=await protectedLauncher!.sourceForAsset(parts[0],parts[1],expectedCookie);await protectedLauncher!.importPdf(choice.filePaths[0],source,expectedCookie);
        });
        return {action:'deny'};
      }
      if (url === 'https://chatgpt.com/settings/usage') { void shell.openExternal(url); return { action: 'deny' }; }
      if (
        target.protocol === "https:" &&
        [
          "www.cicpa.org.cn",
          "www.aicpa-cima.com",
          "developers.openai.com",
          "docs.ollama.com",
          "platform.claude.com",
        ].includes(target.hostname)
      )
        void shell.openExternal(url);
    } catch {}
    return { action: "deny" };
  });
  window.webContents.on("will-navigate", (event, url) => {
    if (new URL(url).origin !== origin) event.preventDefault();
  });
  window.webContents.on("render-process-gone", () => {
    if (!quitting && !selfTest)
      void dialog
        .showMessageBox(window!, {
          type: "warning",
          message: "界面意外关闭，已保存的数据仍保留。",
          buttons: ["重新加载", "退出"],
        })
        .then((r) => (r.response === 0 ? window?.reload() : app.quit()));
  });
  window.on("page-title-updated", (event) => event.preventDefault());
  window.on("closed", () => {
    window = null;
  });
  menu();
  if (selfTest) await runSelfTest();
  else {
    await window.loadURL(origin);
    window.show();
    window.focus();
    if (screenshotPath) await captureScreenshot(screenshotPath);
  }
}

async function captureScreenshot(path: string) {
  if (!window) return;
  if (!window.isVisible()) window.showInactive();
  await window.webContents.executeJavaScript(
    "new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)))",
  );
  await new Promise((resolve) => setTimeout(resolve, 500));
  mkdirSync(dirname(resolve(path)), { recursive: true });
  writeFileSync(path, (await window.webContents.capturePage()).toPNG());
}

async function runSelfTest() {
  if (!window || !service || !explicitData || !reportPath)
    throw new Error("Self-test requires isolated --data-dir and --report");
  const check = (condition: unknown, label: string) => {
    if (!condition) throw new Error("SELF_TEST_FAILED: " + label);
  };
  const unauthorized = await fetch(origin + "/api/state");
  check(unauthorized.status === 401, "unauthorized desktop API");
  const profile = (await localRequest("/api/state")).profile;
  const restored = profile.displayName === "Desktop self-test";
  if (!restored) {
    await localRequest("/api/import", "POST", {
      formatVersion: 1,
      profile: { ...profile, displayName: "Desktop self-test" },
      attempts: [
        {
          id: randomUUID(),
          questionId: "acc-01-v1",
          choice: 1,
          correct: false,
          createdAt: new Date().toISOString(),
          idempotencyKey: randomUUID(),
        },
      ],
      tasks: [
        {
          id: randomUUID(),
          title: "Desktop persistence test",
          subject: "accounting",
          minutes: 25,
          dueDate: "2026-11-02",
          done: true,
        },
      ],
      notes: [
        {
          id: randomUUID(),
          title: "Desktop test note",
          content: "Saved by packaged application",
          subject: "accounting",
          updatedAt: new Date().toISOString(),
        },
      ],
    });
  }
  let teacherPersistenceProof: unknown;
  if (process.argv.includes('--teacher-persistence-test')) {
    const teacherName = 'Desktop synthetic teacher';
    const teachers = await localRequest('/api/ai/teachers');
    let teacher = teachers.find((item: any) => item.name === teacherName);
    const teacherRestored = !!teacher;
    check(teacherRestored === restored, 'teacher restart continuity');
    if (!teacher) {
      teacher = await localRequest('/api/ai/teachers', 'POST', {
        name: teacherName,
        description: 'Isolated desktop acceptance only',
        instructions: 'DESKTOP_TEACHER_PERSISTENCE Explain one short example.',
        mode: 'concept',
        providerId: null,
        enabled: true,
        operationId: randomUUID(),
      });
    }
    const savedTeachers = await localRequest('/api/ai/teachers');
    const savedTeacher = savedTeachers.find((item: any) => item.id === teacher.id);
    check(savedTeachers.length === 5 && savedTeacher?.revision === 1 &&
      savedTeacher.instructions === 'DESKTOP_TEACHER_PERSISTENCE Explain one short example.',
      'teacher configuration decrypted by desktop vault');
    teacherPersistenceProof = {status: 'PASS', count: savedTeachers.length,
      restoredPreviousRun: teacherRestored, name: savedTeacher.name, revision: savedTeacher.revision};
  }
  const initialHub=(await localRequest("/api/state")).studyHub;
  const firstLessonId=initialHub.lessons[0].id;
  if(!restored) {
    await localRequest('/api/study/lessons/'+firstLessonId+'/open','POST',{});
    await localRequest('/api/study/lessons/'+firstLessonId,'PATCH',{completed:true,bookmarked:true});
  }
  check((await localRequest('/api/state')).studyHub.progress.some((p:any)=>p.lessonId===firstLessonId&&p.completed&&p.bookmarked),'knowledge progress persistence');
  let issuerRecoveryProof:unknown;
  const issuerFixture=argument('--issuer-recovery-fixture');
  if(issuerFixture){
    check(statSync(issuerFixture).size<=10*1024*1024,'issuer fixture size');
    const fixture=JSON.parse(readFileSync(issuerFixture,'utf8'));
    check(fixture.format==='DULI_S76_ACCEPTANCE','issuer fixture format');
    const preview=await localRequest('/api/learning/issuers/recovery/restore/preview','POST',{file:fixture.file,password:'S76 synthetic recovery password 2026!'});
    const result=await localRequest('/api/learning/issuers/recovery/restore','POST',{tokenId:preview.tokenId,fingerprint:preview.fingerprint,operationId:randomUUID(),acknowledge:true,oldProfileStopped:true});
    check(result.issuerId===fixture.issuerId&&preview.sourceFingerprint===fixture.sourceFingerprint,'issuer identity continuity');
    const replay=await localRequest('/api/learning/issuers/collections/sign','POST',fixture.replayCollection);
    check(replay.reused===true,'issuer original operation identity');
    const state=await localRequest('/api/learning/content');
    const original=state.packs.find((pack:any)=>pack.key==='publisher-course@v2');
    check(!!original,'issuer historical content restored');
    const before=(await localRequest('/api/learning/issuers')).issuers.find((issuer:any)=>issuer.id===result.issuerId);
    check(before?.withdrawalSequence>=fixture.withdrawalSequence,'issuer retained withdrawal high water');
    const nextVersion='win11-v'+(before.withdrawalSequence+1);
    const pack=structuredClone(original.pack);pack.version=nextVersion;pack.lessons[0].body+='\n合成Win11换账户恢复验收。';
    const signing=await localRequest('/api/learning/issuers/collections/preview','POST',{mode:'file',issuerId:result.issuerId,draft:pack});
    const signed=await localRequest('/api/learning/issuers/collections/sign','POST',{issuerId:result.issuerId,collection:signing.collection,fingerprint:signing.fingerprint,operationId:randomUUID(),acknowledge:true});
    check(signed.reused===false,'issuer new signature after recovery');
    const withdrawal=await localRequest('/api/learning/issuers/withdrawals/preview','POST',{issuerId:result.issuerId,packKeys:['publisher-course@'+nextVersion],reason:'合成换机演练撤回。'});
    const notice=await localRequest('/api/learning/issuers/withdrawals/sign','POST',{input:withdrawal.input,fingerprint:withdrawal.fingerprint,operationId:randomUUID(),acknowledge:true});
    const sequence=JSON.parse(Buffer.from(JSON.parse(notice.contents).statement.payloadBase64,'base64url').toString('utf8')).sequence;
    check(sequence===before.withdrawalSequence+1,'issuer withdrawal sequence continuity');
    const publicIssuers=await localRequest('/api/learning/issuers');
    check(!JSON.stringify(publicIssuers).includes('encryptedPrivateKey')&&!JSON.stringify(publicIssuers).includes('privateKeyPkcs8'),'issuer public state excludes private keys');
    issuerRecoveryProof={status:'PASS',sourceFingerprint:preview.sourceFingerprint,issuerId:result.issuerId,restoreReused:result.reused,originalOperationReused:true,newSignature:true,newSignatureVersion:nextVersion,withdrawalSequence:sequence,publicStateContainsPrivateKey:false};
  }
  const data = await localRequest("/api/state");
  check(
    data.attempts.length === 1 && data.attempts[0].correct === true,
    "deterministic scoring and persistence",
  );
  check(
    data.tasks[0]?.done === true &&
      data.notes[0]?.content === "Saved by packaged application",
    "task and note persistence",
  );
  const backup = await localRequest("/api/export");
  const merged = await localRequest("/api/import", "POST", backup);
  check(
    merged.added.attempts === 0 && merged.added.notes === 0,
    "idempotent restore",
  );
  await window.loadURL(origin);
  for (let count = 0; count < 50; count++) {
    const ready = await window.webContents.executeJavaScript(
      "document.body.innerText.includes('Desktop self-test')",
    );
    if (ready) break;
    if (count === 49) throw new Error("RENDERER_NOT_READY");
    await new Promise((r) => setTimeout(r, 100));
  }
  window.showInactive();
  await window.webContents.executeJavaScript('new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)))');
  const renderer = await window.webContents.executeJavaScript(
    "({title:document.title,hasHome:document.querySelector('.study-desk h1')?.textContent==='学习首页',nodeAvailable:typeof require!=='undefined',width:innerWidth,height:innerHeight,scrollWidth:document.documentElement.scrollWidth})",
  );
  check(
    renderer.hasHome &&
      !renderer.nodeAvailable &&
      renderer.scrollWidth <= renderer.width,
    "renderer isolation and layout: " + JSON.stringify(renderer),
  );
  const navigationProof = process.argv.includes('--navigation-test')
    ? await (await import('../tests/desktop-navigation')).verifyDesktopNavigation(window, argument('--navigation-screenshot'))
    : undefined;
  let toolDirectoryProof;
  if (process.argv.includes('--tool-directory-test')) {
    for (const [engine, title] of [['dsh', '目录验收 DSH']]) {
      const workspace = await localRequest('/api/harness/workspace');
      if (!workspace.conversations.some((conversation: any) => conversation.title === title)) {
        await localRequest('/api/harness/conversations', 'POST', {engine, title, mode: 'live', projectId: null, operationId: randomUUID()});
      }
    }
    toolDirectoryProof = await (await import('../tests/desktop-tool-directory')).verifyDesktopToolDirectory(window, argument('--tool-directory-screenshot'));
  }
  await window.webContents.executeJavaScript(`document.querySelector('button[aria-label="帮助与维护"]')?.click()`);
  await window.webContents.executeJavaScript('new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)))');
  await window.webContents.executeJavaScript(`document.querySelector('button[aria-label="版本与支持"]')?.click()`);
  let releasePage: { version: string; features: number; horizontalOverflow: boolean } | null = null;
  for (let count = 0; count < 50; count++) {
    releasePage = await window.webContents.executeJavaScript(`(() => {
      const heading = document.querySelector('.release-current h2');
      return heading ? {version: heading.textContent, features: document.querySelectorAll('[aria-label="当前功能与使用范围"] article').length,
        horizontalOverflow: document.documentElement.scrollWidth > innerWidth} : null;
    })()`);
    if (releasePage) break;
    await new Promise(resolve => setTimeout(resolve, 100));
  }
  check(releasePage?.version.includes(app.getVersion()) && releasePage.features === 4 && !releasePage.horizontalOverflow, 'release support page navigation and runtime version');
  let programUpdate=await localRequest('/api/release/update/status');
  let updateHandoff=false;
  let delayedChildPid:number|undefined;
  const updateManifest=argument('--update-manifest');
  if(updateManifest){
    check(!!argument('--update-installer'),'update self-test installer selection');
    check(statSync(updateManifest).size<=32768,'update self-test manifest size');
    if(process.argv.includes('--discard-update-test'))await localRequest('/api/release/update/dismiss','POST',{});
    const prepared=await localRequest('/api/release/update/prepare','POST',{manifest:JSON.parse(readFileSync(updateManifest,'utf8')),operationId:randomUUID()});
    check(prepared.candidate?.state==='verified','signed update file preparation');
    if(process.argv.includes('--update-delay-child')){
      const child=spawn(process.execPath,['-e','setTimeout(()=>process.exit(0),45000)'],{env:{...process.env,ELECTRON_RUN_AS_NODE:'1'},windowsHide:true,detached:true,stdio:'ignore'});
      child.on('error',()=>{});child.unref();delayedChildPid=child.pid;
    }
    programUpdate=await localRequest('/api/release/update/install','POST',{candidateId:prepared.candidate.id,operationId:randomUUID(),acknowledge:true});
    check(programUpdate.candidate?.state==='handoff','signed update native handoff');
    updateHandoff=true;
  }
  if(issuerRecoveryProof){
    await window.webContents.executeJavaScript(`document.querySelector('button[aria-label="返回全部功能"]')?.click()`);
    await window.webContents.executeJavaScript('new Promise(resolve=>requestAnimationFrame(()=>requestAnimationFrame(resolve)))');
    await window.webContents.executeJavaScript(`document.querySelector('button[aria-label="学习"]')?.click()`);
    await window.webContents.executeJavaScript('new Promise(resolve=>requestAnimationFrame(()=>requestAnimationFrame(resolve)))');
    await window.webContents.executeJavaScript(`document.querySelector('button[aria-label="教材与知识"]')?.click()`);
    await window.webContents.executeJavaScript('new Promise(resolve=>requestAnimationFrame(()=>requestAnimationFrame(resolve)))');
    await window.webContents.executeJavaScript(`document.querySelector('button[aria-label="考试资料"]')?.click()`);
    await window.webContents.executeJavaScript('new Promise(resolve=>requestAnimationFrame(()=>requestAnimationFrame(resolve)))');
    await window.webContents.executeJavaScript(`document.querySelector('section[aria-label="签发工作台"] summary')?.click()`);
    let recoveryUi=false;
    for(let attempt=0;attempt<50;attempt++){
      recoveryUi=await window.webContents.executeJavaScript(`!!document.querySelector('.issuer-recovery')`);
      if(recoveryUi)break;await new Promise(resolve=>setTimeout(resolve,100));
    }
    check(recoveryUi,'issuer recovery UI reachable');
    await window.webContents.executeJavaScript(`document.querySelector('.issuer-recovery > summary')?.click()`);
    await window.webContents.executeJavaScript('new Promise(resolve=>requestAnimationFrame(()=>requestAnimationFrame(resolve)))');
  }
  if (screenshotPath) await captureScreenshot(screenshotPath);
  mkdirSync(dirname(resolve(reportPath)), { recursive: true });
  writeFileSync(
    reportPath,
    JSON.stringify(
      {
        ok: true,
        packaged: app.isPackaged,
        version: app.getVersion(),
        electron: process.versions.electron,
        node: process.versions.node,
        restoredPreviousRun: restored,
        unauthorizedApiStatus: unauthorized.status,
        attempts: data.attempts.length,
        tasks: data.tasks.length,
        notes: data.notes.length,
        renderer,
        releasePage,
        programUpdate,
        ...(toolDirectoryProof?{toolDirectory:toolDirectoryProof}:{}),
        ...(navigationProof?{navigation:navigationProof}:{}),
        ...(teacherPersistenceProof?{teacherPersistence:teacherPersistenceProof}:{}),
        ...(issuerRecoveryProof?{issuerRecovery:issuerRecoveryProof}:{}),
        ...(delayedChildPid?{delayedChildPid}:{}),
        storage: "SQLite",
        executable: process.execPath,
        at: new Date().toISOString(),
      },
      null,
      2,
    ),
  );
  if(!updateHandoff)app.quit();
}
