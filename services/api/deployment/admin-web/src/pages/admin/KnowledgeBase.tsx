import { ArrowUpRight, LibraryBig } from 'lucide-react';
import { AdminPageHeader } from '../../components/admin/AdminPageHeader';
import { usePanel } from '../../lib/panel';

export default function KnowledgeBase(){
  const {knowledgeStart}=usePanel();
  return <div data-ocid="knowledge.page"><AdminPageHeader ocid="knowledge" title="知识库管理" eyebrow="ADMIN / KNOWLEDGE" description="管理平台公共知识库。"/>
    <section className="entry-card mx-auto w-full max-w-2xl p-6 sm:p-10"><span className="hex-plate h-[3.75rem] w-[3.375rem]" aria-hidden="true"><LibraryBig className="h-6 w-6"/></span>
      <h2 className="mt-5 font-display text-xl font-semibold">平台公共知识库</h2>
      <p className="mt-3 text-sm leading-relaxed text-muted-foreground">进入 WeKnora，维护准备公开发布的资料。用户保存在自己电脑上的私人知识库不在这里。</p>
      {knowledgeStart?<a href={knowledgeStart} className="mt-6 inline-flex items-center gap-2 rounded-md border border-primary/40 px-4 py-2 text-sm text-primary transition hover:bg-primary/10">进入知识库管理 <ArrowUpRight className="h-4 w-4"/></a>:<p role="status" className="mt-6 text-sm text-muted-foreground">知识库入口暂不可用。</p>}
    </section>
  </div>;
}
