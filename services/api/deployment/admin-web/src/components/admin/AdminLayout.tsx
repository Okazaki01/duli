import type {ReactNode} from "react";
import {InternalLink as Link} from "./InternalLink";
import { ArrowLeft, ArrowUpRight, Compass, Menu } from "lucide-react";
import { useEffect, useState } from "react";
import { useApplyAdminPrefs } from "../../hooks/useAdminPrefs";
import { Sheet, SheetContent, SheetDescription, SheetTitle } from "../ui/sheet";
import { AdminSidebarNav } from "./AdminSidebar";
import { adminNavFor } from "./adminNav";

const focusRing =
  "focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-2 focus-visible:ring-offset-background";

/** Friendly in-console message for unknown /admin paths (rendered by the admin splat route). */
export function AdminNotFound() {
  return (
    <section
      data-ocid="admin.not_found.empty_state"
      className="mx-auto mt-6 flex max-w-lg flex-col items-center rounded-lg border border-border bg-card px-6 py-12 text-center md:mt-12"
    >
      <span className="inline-flex h-14 w-14 items-center justify-center rounded-full border border-primary/40 text-primary shadow-bevel">
        <Compass className="h-6 w-6" aria-hidden="true" />
      </span>
      <h1 className="mt-5 font-display text-2xl font-semibold text-foreground">
        没有找到这个后台页面
      </h1>
      <p className="mt-2 text-sm leading-relaxed text-muted-foreground">
        该地址不在后台的六个板块中，可能已调整或输入有误。请从左侧导航选择板块，或返回总览。
      </p>
      <Link
        to="/admin"
        data-ocid="admin.not_found.primary_button"
        className={`mt-6 inline-flex h-10 items-center gap-1.5 rounded-md bg-primary px-4 text-sm font-medium text-primary-foreground transition-snap hover:opacity-90 ${focusRing}`}
      >
        <ArrowLeft className="h-4 w-4" aria-hidden="true" />
        返回总览
      </Link>
    </section>
  );
}

/** Console shell for /admin/*: sidebar (drawer on mobile) + sticky top bar with 示例数据 tag. */
export function AdminLayout({children,pathname,logout}:{children:ReactNode;pathname:string;logout:()=>void}) {
  useApplyAdminPrefs();

  const active = adminNavFor(pathname);
  const label = active?.label ?? "页面未找到";
  const code = active?.code ?? "NOT FOUND";
  const [open, setOpen] = useState(false);

  // close the drawer whenever the route changes
  const [prevPath, setPrevPath] = useState(pathname);
  if (pathname !== prevPath) {
    setPrevPath(pathname);
    setOpen(false);
  }

  useEffect(() => {
    document.title = `${label} · 独砺后台`;
    window.scrollTo({ top: 0, left: 0, behavior: "auto" });
  }, [label]);

  useEffect(
    () => () => {
      document.title = "独砺 DULI";
    },
    [],
  );

  return (
    <div className="admin-shell flex min-h-screen" data-ocid="admin.page">
      <aside
        className="admin-sidebar sticky top-0 hidden h-screen w-[248px] shrink-0 px-4 py-6 md:block"
        data-ocid="admin.sidebar.panel"
      >
        <AdminSidebarNav active={active} scope="nav" />
      </aside>

      <Sheet open={open} onOpenChange={setOpen}>
        <SheetContent
          side="left"
          data-ocid="admin.drawer.sheet"
          className="admin-sidebar w-[272px] border-r border-border px-4 py-6"
        >
          <SheetTitle className="sr-only">后台导航</SheetTitle>
          <SheetDescription className="sr-only">切换后台页面</SheetDescription>
          <AdminSidebarNav
            active={active}
            scope="drawer"
            onNavigate={() => setOpen(false)}
          />
        </SheetContent>
      </Sheet>

      <div className="flex min-w-0 flex-1 flex-col">
        <header
          className="admin-topbar sticky top-0 z-40"
          data-ocid="admin.topbar.section"
        >
          <div className="flex h-16 items-center gap-3 px-4 md:h-[72px] md:px-8">
            <button
              type="button"
              data-ocid="admin.drawer.open_modal_button"
              aria-label="打开后台导航"
              aria-expanded={open}
              onClick={() => setOpen(true)}
              className={`-ml-1 inline-flex h-11 w-11 shrink-0 items-center justify-center rounded-md border border-border text-foreground transition-snap hover:border-primary/50 hover:text-primary md:hidden ${focusRing}`}
            >
              <Menu className="h-5 w-5" aria-hidden="true" />
            </button>

            <div className="min-w-0 flex-1">
              <p className="hidden font-mono text-[11px] uppercase tracking-[0.18em] text-muted-foreground sm:block">
                Admin <span className="text-primary/70">/</span> {code}
              </p>
              <div className="flex min-w-0 items-center gap-2.5 sm:mt-1">
                <p
                  className="truncate font-display text-lg font-semibold text-foreground md:text-xl"
                  data-ocid="admin.topbar.title"
                >
                  {label}
                </p>

              </div>
            </div>

            <a
              href="https://duli-ai.cn/"
              data-ocid="admin.topbar.back_link"
              className={`inline-flex h-9 shrink-0 items-center gap-1.5 rounded-md border border-border px-3 text-[13px] font-medium text-foreground shadow-bevel transition-snap hover:border-primary/60 hover:text-primary ${focusRing}`}
            >
              返回官网
              <ArrowUpRight className="h-3.5 w-3.5" aria-hidden="true" />
            </a>
            <button onClick={logout} className="h-9 rounded-md border border-border px-3 text-[13px] hover:text-primary">退出</button>
          </div>
        </header>

        <main className="flex-1 p-4 md:p-8" data-ocid="admin.main.section">
          {children}
        </main>
      </div>
    </div>
  );
}
