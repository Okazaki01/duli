import NotificationCenter from "./notifications/NotificationCenter";
import {
  AlertCircle,
  BookOpen,
  CalendarDays,
  ChartNoAxesCombined,
  ChevronLeft,
  ChevronRight,
  CircleHelp,
  Download,
  Layers,
  ListChecks,
  LayoutDashboard,
  Library as LibraryIcon,
  LoaderCircle,
  Menu,
  PenLine,
  RotateCcw,
  Settings2,
  ShieldCheck,
  SlidersHorizontal,
  Sparkles,
  UserRound,
  X,
} from "lucide-react";
import React from "react";
import { createRoot } from "react-dom/client";
import "./styles.css";
import "./theme.css";
import GlobalSearch from "./components/GlobalSearch";
import AssistantPanel,{AssistantButton} from './assistant/AssistantPanel';
import ContentLibrary from "./p2/ContentLibrary";
import EnrollmentDialog from "./p2/EnrollmentDialog";
import LearningWorkbench from './learning-core/LearningWorkbench';

import AssetCenter from "./assets-center/AssetCenter";
import ExtensionCenter from './extensions/ExtensionCenter';
import TaskCenter from "./task-center/TaskCenter";
import DiagnosticsCenter from "./diagnostics/DiagnosticsCenter";
import Analytics from "./pages/Analytics";
import Account from "./pages/Account";
import Dashboard from "./pages/Dashboard";
import Learn from "./pages/Learn";
import Library from "./pages/Library";
import Mentor from "./ai-tutor/Classroom";
import TeacherConfig from './ai-tutor/TeacherConfig';
import CaseSimulation from './case-sim/CaseSimulation';
import FriendsCenter from './friends/FriendsCenter';
import LocalTools from "./local-tools/LocalTools";
import WikiDesk from './wiki/WikiDesk';
import KnowledgeWorkspace from './knowledge-system/KnowledgeWorkspace';
import AgentPresets from './harness/AgentPresets';
import HarnessConsole from "./harness/HarnessConsole";
import BridgeConsole from "./developer-bridge/BridgeConsole";
import WorkforceCenter from './workforce/WorkforceCenter';
import WorkflowsCenter from './workflows/WorkflowsCenter';
import LearningBridge from './learning-bridge/LearningBridge';
import GovernanceCenter from './governance/GovernanceCenter';
import ManagementDialog from './governance/ManagementDialog';
import Models from "./pages/Models";
import Plan from "./pages/Plan";
import Practice from "./pages/Practice";
import Review from "./pages/Review";
import Roadmap from "./pages/Roadmap";
import Release from './pages/Release';
import { useWorkspaceState, WorkspaceContext } from "./workspace";
import AccountWebEntry from './account-web/AccountWebEntry';
import AccountWebDevices from './account-web/AccountWebDevices';
import AccountLearning from './account-web/AccountLearning';
import { isAccountWeb } from './account-web/api';
import './workbench.css';
import './workbench-modules.css';
import './layout.css';
import './usability.css';
import { navigation, navigationTree, findNavigationTrail, visibleNavigation, type NavigationBranch } from './navigation';
import sixSubjectIcon from '../assets/duli-six.svg';
import {MotionControl, MotionProvider} from './instrument/motion';
import {EyeComfortControl, EyeComfortProvider} from './instrument/EyeComfort';
import {CircuitLayer} from './instrument/circuit';
import './instrument/circuit.css';
import './instrument/shell.css';
import './instrument/submenu-theme.css';
import './instrument/redesign-harness.css';
import './instrument/redesign-learning.css';
import './instrument/redesign-studios.css';

const LEAF_DESCRIPTIONS: Partial<Record<string, string>> = {
  dashboard: '查看六科进度、今日日程与下一步学习建议',
  study: '按科目与章节沉浸阅读 2026 年度正版教材',
  wiki: '整理带出处的考点草稿并运行本机 Laya 核对',
  learn: '按科目浏览核心知识卡与结构化公式要点',
  'annual-content': '管理年度大纲、资料版本与学习资料集',
  practice: '按章节与考点刷题练习，即时查看解析',
  review: '集中攻克错题与到期记忆复习卡片',
  analytics: '查看六科掌握度统计与练习历史轨迹',
  plan: '制定每日学习预算与阶段性备考排期',
  library: '编写、整理与同步个人学习笔记文稿',
  mentor: '选择自定义 AI 导师，围绕教材原文一对一上课',
  'case-sim': '单人离线公司经营模拟、六科共办卷宗与好友联机协作',
  'teacher-config': '自定义 AI 导师人设、教学风格与默认模型',
  friends: '通过公开独砺 ID 管理真人好友与联机房间邀请',
  harness: '全功能 AI 对话、工具调用与可控工作轨迹',
  'agent-presets': '管理个人 Agent 提示预设与工作方式模板',
  workflows: '可视化编排多步骤自动化工作流画布',
  workforce: '查看与分配多智能体协作任务事项',
  'learning-bridge': '把 AI 产出整理并转换为正式学习笔记',
  'local-tools': '授权 AI 只读访问本机指定学习文件夹',
  assets: '集中管理本机导入资料、私人文件与公共资源',
  extensions: '管理插件、MCP 服务、技能与 dli 命令行工具',
  account: '登录独砺云端账号、同步数据与管理服务地址',
  models: '配置 OpenAI、DeepSeek、Claude、Ollama 与私人订阅',
  governance: '配置运行权限、用量边界与受控执行安全策略',
  tasks: '查看后台长任务队列、进度与恢复状态',
  release: '查看当前版本信息、安全更新与学习数据备份',
  'developer-bridge': '提交问题反馈、查看诊断提案与受控修复状态',
  diagnostics: '运行本机健康检查、排查服务连接与日志故障',
  roadmap: '查看独砺功能演进路线与各阶段完成状态',
};
const AccountDashboard = React.lazy(() => import('./pages/AccountDashboard'));
const Neurons = React.lazy(() => import('./neurons/Neurons'));
function NavigationBreadcrumb({ path, page, onNavigate }: { path: NavigationBranch[]; page: string; onNavigate: (path: NavigationBranch[]) => void }) {
  return <nav className="breadcrumb" aria-label="功能路径">
    <button onClick={() => onNavigate([])} aria-label="返回全部功能">独砺</button>
    {path.map((branch, index) => <React.Fragment key={branch.id}>
      <ChevronRight size={12} aria-hidden="true" />
      <button onClick={() => onNavigate(path.slice(0, index + 1))}>{branch.label}</button>
    </React.Fragment>)}
    {page !== 'navigation' && <><ChevronRight size={12} aria-hidden="true" />
    <strong>{navigation.find(item => item.id === page)?.label}</strong></>}
  </nav>;
}
function App() {
  const workspace = useWorkspaceState();
  const [harnessNavOpen, setHarnessNavOpen] = React.useState(false);
  const harnessNavTimer = React.useRef<number | undefined>(undefined);
  const harnessNavPinned = React.useRef(false);
  const [navigationPath, setNavigationPath] = React.useState<NavigationBranch[]>([]);
  const previousPage = React.useRef(workspace.page);
  React.useEffect(()=>{
    if(!workspace.mobile)return;
    const close=(event:KeyboardEvent)=>{if(event.key==='Escape'){workspace.setMobile(false);document.querySelector<HTMLButtonElement>('.mobile-toggle')?.focus();}};
    window.addEventListener('keydown',close);return()=>window.removeEventListener('keydown',close);
  },[workspace.mobile,workspace.setMobile]);
  const {
    state,
    page,
    toast,
    setToast,
    error,
    settings,
    setSettings,
    mobile,
    setMobile,
    go,
    wrong,
    exportData,
  } = workspace;
  const openHarnessNav = () => { window.clearTimeout(harnessNavTimer.current); setHarnessNavOpen(true); };
  const closeHarnessNav = () => { window.clearTimeout(harnessNavTimer.current); harnessNavTimer.current = window.setTimeout(() => { if (!harnessNavPinned.current) setHarnessNavOpen(false); }, 180); };
  function openNavigation(path: NavigationBranch[]) {
    if (path.at(-1)?.id === 'kb-space' && state?.runtime?.mode !== 'account-web') {
      go('kb-personal');
      return;
    }
    if (!go('navigation')) return;
    setNavigationPath(path);
  }
  React.useEffect(() => {
    if (previousPage.current === page) return;
    previousPage.current = page;
    if (page !== 'navigation') setNavigationPath(findNavigationTrail(navigationTree, page) ?? []);
  }, [page]);
  React.useEffect(() => {
    if (page !== "harness") { harnessNavPinned.current = false; setHarnessNavOpen(false); return; }
    const escape = (event: KeyboardEvent) => { if (event.key === "Escape") { harnessNavPinned.current = false; setHarnessNavOpen(false); } };
    window.addEventListener("keydown", escape);
    return () => { window.clearTimeout(harnessNavTimer.current); window.removeEventListener("keydown", escape); };
  }, [page]);
  if (error)
    return (
      <div className="startup">
        <AlertCircle />
        <h1>工作区暂时无法连接</h1>
        <p>{error}</p>
        <button onClick={() => location.reload()}>重新连接</button>
      </div>
    );
  if (!state)
    return (
      <div className="startup">
        <LoaderCircle className="spin" />
        <p>正在打开你的学习工作区…</p>
      </div>
    );
  const accountWeb = state.runtime?.mode === 'account-web';
  if(page==='neurons'&&!accountWeb)return <WorkspaceContext.Provider value={{...workspace,state}}>
    <AssistantPanel key="product-assistant"/>
    <React.Suspense fallback={<main className="startup">正在展开星图…</main>}><Neurons /></React.Suspense>
  </WorkspaceContext.Provider>;
  if(!accountWeb&&(page==='kb-personal'||page==='kb-public'))return <WorkspaceContext.Provider value={{...workspace,state}}>
    <AssistantPanel key="product-assistant"/>
    <KnowledgeWorkspace view={page==='kb-public'?'published':'personal'} />
  </WorkspaceContext.Provider>;
  const currentBranch = navigationPath.at(-1);
  const menuItems = visibleNavigation(currentBranch?.children ?? navigationTree, accountWeb);
  const currentPageTrail = page === 'navigation' ? navigationPath : findNavigationTrail(navigationTree, page) ?? [];
  return (
    <WorkspaceContext.Provider value={{ ...workspace, state }}>
      {!accountWeb&&<AssistantPanel key="product-assistant"/>}
      {!accountWeb && <ManagementDialog />}
      <div
        data-page={page}
        onInvalidCapture={event => {
          let section = (event.target as HTMLElement).closest('details');
          while (section) {
            section.open = true;
            section = section.parentElement?.closest('details') ?? null;
          }
        }}
        className={
          "app-shell layout-v2 " +
          (state.runtime?.mode === "desktop" ? "desktop-chrome " : "") +
          (page === "harness" ? "harness-mode " : "") +
          (accountWeb ? "account-web" : "duli-instrument")
        }
      >
        {!accountWeb && <CircuitLayer route={page==='navigation' ? currentBranch?.id ?? 'directory' : page} drawer={mobile||harnessNavOpen}/>}
        {mobile && (
          <div className="sidebar-backdrop" onClick={() => setMobile(false)} />
        )}
        {page === "harness" && <><div className="harness-nav-sensor" aria-hidden="true" onPointerEnter={event => { if (event.pointerType === "mouse") openHarnessNav(); }} onPointerLeave={event => { if (event.pointerType === "mouse") closeHarnessNav(); }} /><button type="button" className="harness-nav-edge" aria-label="打开应用导航" aria-expanded={harnessNavOpen} onPointerEnter={event => { if (event.pointerType === "mouse") openHarnessNav(); }} onPointerLeave={event => { if (event.pointerType === "mouse") closeHarnessNav(); }} onFocus={event => { if (event.currentTarget.matches(":focus-visible")) openHarnessNav(); }} onClick={() => { harnessNavPinned.current = !harnessNavPinned.current; window.clearTimeout(harnessNavTimer.current); setHarnessNavOpen(harnessNavPinned.current); }}><Menu size={16} /></button></>}
        <aside className={`sidebar ${mobile ? "open" : ""} ${mobile||harnessNavOpen?'nav-open':''} ${page === "harness" && harnessNavOpen ? "harness-nav-open" : ""}`}
          inert={page === "harness" && !harnessNavOpen}
          onPointerEnter={page === "harness" ? openHarnessNav : undefined}
          onPointerLeave={page === "harness" ? (event) => { if (event.pointerType === "mouse") closeHarnessNav(); } : undefined}
          onFocus={page === "harness" ? openHarnessNav : undefined}
          onBlur={page === "harness" ? (event) => { if (!event.currentTarget.contains(event.relatedTarget)) closeHarnessNav(); } : undefined}>
          <a
            className="brand"
            href="#"
            onClick={(e) => {
              e.preventDefault();
              if (page === "dashboard") setNavigationPath(findNavigationTrail(navigationTree, "dashboard") ?? []);
              else go("dashboard");
            }}
          >
            <img className="duli-mark" src={sixSubjectIcon} alt="" width="40" height="40"/>
            <div>
              独砺 <span>DULI</span>
              <small>经年磨一剑 · 孤锋自成山</small>
            </div>
          </a>
          <div className="workspace-tag">
            <span className="status-dot" /> 中国 CPA · 个人学习空间{" "}
            <ChevronRight size={13} />
          </div>
          {page === 'harness' && <NavigationBreadcrumb path={navigationPath} page={page} onNavigate={openNavigation} />}
          <div className="nav-level-heading">
            {currentBranch && <button className="nav-back" aria-label="返回上一级菜单" onClick={() => openNavigation(navigationPath.slice(0, -1))}><ChevronLeft size={16} /></button>}
            <div><small>{currentBranch ? '返回上方路径切换功能' : '从这里开始'}</small><strong>{currentBranch?.label ?? '你想做什么？'}</strong></div>
          </div>
          <nav aria-label="应用功能">
            <div className="nav-page" key={currentBranch?.id ?? 'root'}>
            {menuItems.map(n => 'children' in n ? <button
              key={n.id}
              className={`nav-branch ${currentPageTrail.some(branch => branch.id === n.id) ? 'contains-active' : ''}`}
              aria-label={n.label}
              onClick={() => openNavigation([...navigationPath, n])}
            ><n.icon size={19} /><span><strong>{n.label}</strong><small>{n.description}</small></span>{n.id==='mentor-space'&&<span className="nav-mark nav-mark-ai">AI</span>}<ChevronRight className="nav-drill-arrow" size={14} /></button> : (
                <button
                  key={n.id}
                  className={`nav-item ${page === n.id ? "active" : ""}`}
                  aria-label={n.label}
                  aria-current={page === n.id ? 'page' : undefined}
                  title={n.label}
                  disabled={workspace.workspaceBusy}
                  onClick={() => go(n.id)}
                >
                  <n.icon size={18} />
                  <span>{n.label}</span>
                  {n.id === "review" && wrong.length+(state.learningCore?.statistics.dueReviews??0) > 0 && (
                    <b>{wrong.length+(state.learningCore?.statistics.dueReviews??0)}</b>
                  )}
                  {n.id === 'harness' && <span className="nav-mark nav-mark-harness">harness</span>}
                </button>
            ))}
            </div>
          </nav>
          <div className="sidebar-bottom">
            <div className="small-leaf">
              <ShieldCheck size={19} />
              <span>
                {accountWeb ? '账号学习空间' : '本机个人工作区'}<small>{accountWeb ? '学习记录保存在账号' : '数据保存在当前电脑'}</small>
              </span>
            </div>
            <button
              className="profile-button"
              onClick={() => setSettings(true)}
            >
              <span className="avatar">{state.profile.displayName[0]}</span>
              <div>
                {state.profile.displayName}
                <small>管理学习档案</small>
              </div>
              <Settings2 size={17} />
            </button>
            {!accountWeb&&<AssistantButton/>}
          </div>
        </aside>
        {!accountWeb && page!=='harness' && <nav className="instrument-rail" aria-label="主要功能">
          <button className="rail-brand" title="学习首页" aria-label="独砺学习首页" onClick={()=>go('dashboard')}><img className="duli-mark" src={sixSubjectIcon} alt="" width="38" height="38"/></button>
          <button aria-current={page==='dashboard'?'page':undefined} onClick={()=>go('dashboard')}><LayoutDashboard size={19}/>总览</button>
          {navigationTree.map(node=><button key={node.id} title={node.label} aria-label={node.label} aria-current={page===node.id||page!=='dashboard'&&currentPageTrail[0]?.id===node.id?'page':undefined} onClick={()=>'children' in node?openNavigation([node]):go(node.id)}><node.icon size={19}/>{node.label}</button>)}
          <button className="rail-profile" title="管理学习档案" aria-label="管理学习档案" onClick={()=>setSettings(true)}><UserRound size={19}/>学习档案</button>
          <AssistantButton/>
        </nav>}
        <div className="main-shell">
          <header className="topbar">
            <button
              className="mobile-toggle icon-button"
              onClick={() => setMobile(true)}
              aria-label="打开导航"
            >
              <Menu />
            </button>
            {!accountWeb && <button type="button" className="duli-brand" title="学习首页" onClick={()=>go('dashboard')}><img src={sixSubjectIcon} alt="" width="27" height="27"/><strong>独砺</strong></button>}
            <NavigationBreadcrumb path={navigationPath} page={page} onNavigate={openNavigation} />
            {page==='dashboard'&&<EyeComfortControl/>}
            {!accountWeb && <GlobalSearch />}
            <div className="topbar-right">
              {!accountWeb && <MotionControl/>}
              {!accountWeb && <NotificationCenter />}
              <span className="local-indicator">
                <span className="status-dot" />
                {accountWeb ? '账号学习空间' : state.runtime?.mode === "desktop"
                  ? "桌面应用已就绪"
                  : "本机学习可用"}
              </span>
              {!accountWeb && <button
                className="context-pill"
                onClick={() => setSettings(true)}
              >
                {state.profile.stage === "professional"
                  ? "专业阶段"
                  : "综合阶段"}
                <span>·</span>目标 {state.profile.targetYear}
                <Settings2 size={13} />
              </button>}
              {!accountWeb && <button
                className="icon-button"
                aria-label="导出学习数据"
                title="导出学习数据"
                onClick={exportData}
              >
                <Download size={18} />
              </button>}
            </div>
          </header>
          {!accountWeb && currentBranch && page!=='dashboard' && page!=='harness' && <div className="context-bar"><nav className="section-nav" aria-label={`${currentBranch.label}子菜单`}>{menuItems.map(item=><button type="button" key={item.id} disabled={workspace.workspaceBusy} aria-current={item.id===page?'page':undefined} onClick={()=>'children' in item?openNavigation([...navigationPath,item]):go(item.id)}>{item.label}{item.id==='harness'&&<span className="nav-mark nav-mark-harness">harness</span>}</button>)}</nav></div>}
          <main data-route={page==='dashboard'?'home':page==='navigation'?currentBranch?.id??'directory':page}>
            {page === 'navigation' && <section className="navigation-directory" data-branch={currentBranch?.id ?? 'directory'} aria-label={currentBranch ? `${currentBranch.label}功能导航` : '全部功能导航'}>
              <header>
                <div className="dir-telemetry-row">
                  <span className="dir-telemetry-dot" aria-hidden="true" />
                  <span>{currentBranch ? `${currentBranch.label}模块` : '全功能索引'}</span>
                  <span>·</span>
                  <span>{menuItems.length} 项可用入口</span>
                </div>
                <h1>{currentBranch?.label ?? '全部功能'}</h1>
                {currentBranch && <p>{currentBranch.description}</p>}
              </header>
              <div className="navigation-directory-items directory-grid">
                {menuItems.map(item => <button key={item.id} type="button" disabled={workspace.workspaceBusy}
                  onClick={() => 'children' in item ? openNavigation([...navigationPath, item]) : go(item.id)}>
                  <item.icon size={20} aria-hidden="true" />
                  <span>
                    <strong>{item.label}</strong>
                    {'children' in item
                      ? <small>{item.description}</small>
                      : <small>{LEAF_DESCRIPTIONS[item.id] ?? item.label}</small>}
                  </span>
                  {item.id === 'mentor-space' && <span className="nav-mark nav-mark-ai">AI</span>}
                  {item.id === 'harness' && <span className="nav-mark nav-mark-harness">harness</span>}
                  <ChevronRight size={15} aria-hidden="true" />
                </button>)}
              </div>
            </section>}
            {page === "dashboard" && accountWeb && <section className="panel aw-dashboard-intro"><div><h2>你的学习从这里继续</h2><p>教材进度、练习、计划与笔记保存在当前账号。</p></div><button className="secondary" onClick={() => go('study')}>开始读教材</button><button className="secondary" onClick={() => go('practice')}>开始做题</button></section>}
            {page === "dashboard" && (accountWeb ? <React.Suspense fallback={<p role="status">正在读取学习首页…</p>}><AccountDashboard/></React.Suspense> : <Dashboard />)}
            {page === "learn" && <Learn />}
            {page === "study" && (accountWeb ? <AccountLearning view="textbooks" /> : <LearningWorkbench initialView="textbooks"/>)}
            {page === "annual-content" && <ContentLibrary />}
            {page === "practice" && (accountWeb ? <AccountLearning view="practice" /> : <LearningWorkbench initialView="practice"/>)}
            {page === "review" && (accountWeb ? <AccountLearning view="review" /> : <LearningWorkbench initialView="review"/>)}
            {page === "plan" && (accountWeb ? <AccountLearning view="plan" /> : <LearningWorkbench initialView="plan"/>)}
            {page === "assets" && <AssetCenter />}
            {page === 'extensions' && <ExtensionCenter />}
            {page === "tasks" && <TaskCenter />}
            {page === "diagnostics" && <DiagnosticsCenter />}
            {page === "developer-bridge" && <BridgeConsole />}
            {page === "library" && <Library />}
            {page === "account" && (accountWeb ? <AccountWebDevices /> : <Account />)}
            {page === "mentor" && <Mentor />}
            {page === "case-sim" && <CaseSimulation />}
            {page === "friends" && <FriendsCenter />}
            {page === 'wiki' && <WikiDesk />}
            {page === 'agent-presets' && <AgentPresets />}
            {page === 'teacher-config' && <TeacherConfig />}
            {page === "local-tools" && <LocalTools />}
            {page === "harness" && <HarnessConsole entry={workspace.harnessEntry} consumeEntry={()=>workspace.setHarnessEntry(null)} />}
            {page === "workforce" && <WorkforceCenter />}
            {page === "learning-bridge" && <LearningBridge />}
            {page === "workflows" && <WorkflowsCenter />}
            {page === "governance" && <GovernanceCenter />}
            {page === "analytics" && (accountWeb ? <AccountLearning view="statistics" /> : <LearningWorkbench initialView="statistics"/>)}
            {page === "models" && <Models />}
            {page === "roadmap" && <Roadmap />}
            {page === 'release' && <Release />}
            <footer className="main-footer">
              <span>独砺 · 个人学习工作区</span>
              <span>
                {accountWeb ? '账号 Web' : state.runtime?.mode === "desktop"
                  ? "Windows 桌面版"
                  : "本地版"}{" "}
                v{state.runtime?.appVersion ?? "0.2.0"} · {accountWeb ? '账号保存' : '本地保存'}
              </span>
            </footer>
          </main>
        </div>
        {settings && <EnrollmentDialog />}
        {toast && (
          <div className="toast" role="status">
            <CircleHelp size={18} />
            <span>{toast}</span>
            <button onClick={() => setToast("")} aria-label="关闭提示">
              <X size={15} />
            </button>
          </div>
        )}
      </div>
    </WorkspaceContext.Provider>
  );
}
createRoot(document.getElementById("root")!).render(<EyeComfortProvider>{isAccountWeb() ? <AccountWebEntry><App /></AccountWebEntry> : <MotionProvider><App /></MotionProvider>}</EyeComfortProvider>);
