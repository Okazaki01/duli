import {InternalLink as Link} from "./InternalLink";
import { BrandMark } from "../BrandMark";
import { ADMIN_NAV, type AdminNavItem } from "./adminNav";

const focusRing =
  "focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-2 focus-visible:ring-offset-background";

interface AdminSidebarNavProps {
  /** null on an unknown /admin path: no item is current */
  active: AdminNavItem | null;
  /** ocid prefix: admin.nav (desktop) or admin.drawer (mobile) */
  scope: "nav" | "drawer";
  onNavigate?: () => void;
}

/** Brand block + six console sections; the active item carries a lit light-trace bar. */
export function AdminSidebarNav({
  active,
  scope,
  onNavigate,
}: AdminSidebarNavProps) {
  return (
    <div className="flex h-full flex-col">
      <Link
        to="/admin"
        onClick={onNavigate}
        data-ocid={`admin.${scope}.brand.link`}
        className={`flex items-center gap-3 rounded-md px-2 py-1 ${focusRing}`}
        aria-label="独砺后台总览"
      >
        <BrandMark className="h-9 w-9" />
        <span className="flex flex-col leading-tight">
          <span className="font-display text-[15px] font-semibold tracking-wide text-foreground">
            独砺 <span className="text-primary">DULI</span>
          </span>
          <span className="text-[11px] text-muted-foreground">
            AI CPA 学习平台 · 后台
          </span>
        </span>
      </Link>

      <p className="mt-8 px-3 font-mono text-[10px] uppercase tracking-[0.22em] text-muted-foreground">
        Console
      </p>
      <nav aria-label="后台导航" className="mt-3 pl-3">
        <ul className="flex flex-col gap-1">
          {ADMIN_NAV.map((item) => {
            const Icon = item.icon;
            const current = item.id === active?.id;
            return (
              <li key={item.id}>
                <Link
                  to={item.to}
                  onClick={onNavigate}
                  data-ocid={`admin.${scope}.${item.id}.link`}
                  aria-current={current ? "page" : undefined}
                  className={`admin-nav-item ${focusRing}`}
                >
                  <Icon className="h-4 w-4 shrink-0" aria-hidden="true" />
                  <span className="truncate">{item.label}</span>
                </Link>
              </li>
            );
          })}
        </ul>
      </nav>

    </div>
  );
}
