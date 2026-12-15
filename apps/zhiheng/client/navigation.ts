import { BookOpen, BriefcaseBusiness, CalendarDays, ChartNoAxesCombined, Layers, LayoutDashboard, Library, ListChecks, PenLine, Puzzle, RotateCcw, Settings2, ShieldCheck, SlidersHorizontal, Sparkles, UserRound, Users } from 'lucide-react';

import { Database, FolderClosed, Globe2, Orbit } from 'lucide-react';
import { productPages } from '../shared/product-pages';
const pageIcons = {
  'kb-personal': FolderClosed,
  'kb-public': Globe2,
  'neurons': Orbit,
  'dashboard': LayoutDashboard,
  'learn': BookOpen,
  'study': BookOpen,
  'wiki': Library,
  'annual-content': BookOpen,
  'practice': PenLine,
  'review': RotateCcw,
  'plan': CalendarDays,
  'mentor': Sparkles,
  'case-sim': BriefcaseBusiness,
  'teacher-config': Settings2,
  'friends': Users,
  'local-tools': ShieldCheck,
  'harness': SlidersHorizontal,
  'agent-presets': ListChecks,
  'workforce': ListChecks,
  'learning-bridge': BookOpen,
  'workflows': Layers,
  'governance': ShieldCheck,
  'assets': Layers,
  'extensions': Puzzle,
  'tasks': ListChecks,
  'diagnostics': ShieldCheck,
  'developer-bridge': ShieldCheck,
  'library': Library,
  'account': UserRound,
  'analytics': ChartNoAxesCombined,
  'models': SlidersHorizontal,
  'roadmap': Layers,
  'release': ShieldCheck,
};
export const navigation = productPages.map(page=>({...page,icon:pageIcons[page.id]}));
export type NavigationLeaf = (typeof navigation)[number];
export type NavigationBranch = { id: string; label: string; icon: typeof BookOpen; description: string; children: readonly NavigationNode[] };
export type NavigationNode = NavigationLeaf | NavigationBranch;
const leaf = (id: NavigationLeaf['id']) => navigation.find(item => item.id === id)!;

export const navigationTree: readonly NavigationNode[] = [
  { id: 'learning-space', label: '学习', icon: BookOpen, description: '看教材、做题、记笔记', children: [
    leaf('dashboard'),
    { id: 'knowledge-space', label: '教材与知识', icon: Library, description: '读教材、查知识点和考试资料', children: [leaf('study'), leaf('wiki'), leaf('learn'), leaf('annual-content')] },
    { id: 'practice-space', label: '练习与复习', icon: PenLine, description: '做题、复习错题、查看进度', children: [leaf('practice'), leaf('review'), leaf('analytics')] },
    leaf('plan'), leaf('library'),
  ] },
  { id: 'mentor-space', label: 'AI 导师', icon: Sparkles, description: '选择教师、情景模拟与备考指导', children: [leaf('mentor'), leaf('case-sim'), leaf('teacher-config')] },
  leaf('friends'),
  leaf('neurons'),
  { id:'kb-space', label:'知识库系统', icon:Database, description:'管理本机资料，向知识库提问', children:[leaf('kb-personal'),leaf('kb-public')] },
  { id: 'agent-space', label: 'AI 工作台', icon: Sparkles, description: '运行个人 Agent、安排工作流程', children: [
    leaf('harness'),leaf('agent-presets'),
    { id: 'collaboration-space', label: '工作流与助手', icon: Layers, description: '设计步骤、分配任务、保存成果', children: [leaf('workflows'), leaf('workforce'), leaf('learning-bridge')] },
    leaf('local-tools'),
  ] },
  { id: 'asset-space', label: '资产与扩展', icon: Layers, description: '管理文件、插件、MCP 和技能', children: [leaf('assets'), leaf('extensions')] },
  { id: 'connection-space', label: '账号与设置', icon: SlidersHorizontal, description: '登录账号、连接 AI、管理权限', children: [
    leaf('account'), leaf('models'), leaf('governance'),
    leaf('tasks'),
  ] },
  { id: 'development-space', label: '帮助与维护', icon: Settings2, description: '反馈问题、排查故障、查看进展', children: [leaf('release'), leaf('developer-bridge'), leaf('diagnostics'), leaf('roadmap')] },
];

export function findNavigationTrail(nodes: readonly NavigationNode[], page: string): NavigationBranch[] | null {
  for (const node of nodes) {
    if ('children' in node) {
      const trail = findNavigationTrail(node.children, page);
      if (trail) return [node, ...trail];
    } else if (node.id === page) return [];
  }
  return null;
}

export function visibleNavigation(nodes: readonly NavigationNode[], accountWeb: boolean): NavigationNode[] {
  if (!accountWeb) return [...nodes];
  return nodes.flatMap<NavigationNode>(node => {
    if ('children' in node) {
      const children = visibleNavigation(node.children, true);
      return children.length ? [{ ...node, children }] : [];
    }
    return ['dashboard', 'study', 'practice', 'review', 'plan', 'library', 'account', 'analytics'].includes(node.id) ? [node] : [];
  });
}
