import {
  CircleUserRound,
  LayoutGrid,
  LibraryBig,
  type LucideIcon,
  MessageSquareText,
  ServerCog,
  ShieldCheck,
} from "lucide-react";

export type AdminPath =
  | "/admin"
  | "/admin/accounts"
  | "/admin/super"
  | "/admin/feedback"
  | "/admin/resources"
  | "/admin/knowledge";

export interface AdminNavItem {
  /** data-ocid token: admin.nav.<id>.link */
  id: string;
  label: string;
  /** mono eyebrow segment, e.g. ADMIN / OVERVIEW */
  code: string;
  to: AdminPath;
  icon: LucideIcon;
}

export const ADMIN_NAV: readonly AdminNavItem[] = [
  {
    id: "overview",
    label: "总览",
    code: "OVERVIEW",
    to: "/admin",
    icon: LayoutGrid,
  },
  {
    id: "accounts",
    label: "账户管理",
    code: "ACCOUNTS",
    to: "/admin/accounts",
    icon: CircleUserRound,
  },
  {
    id: "super",
    label: "超级账户区块",
    code: "SUPER",
    to: "/admin/super",
    icon: ShieldCheck,
  },
  {
    id: "feedback",
    label: "用户反馈",
    code: "FEEDBACK",
    to: "/admin/feedback",
    icon: MessageSquareText,
  },
  {
    id: "resources",
    label: "资源管理",
    code: "RESOURCES",
    to: "/admin/resources",
    icon: ServerCog,
  },
  {
    id: "knowledge",
    label: "公共知识库",
    code: "KNOWLEDGE",
    to: "/admin/knowledge",
    icon: LibraryBig,
  },
];

/** Normalise trailing slashes; returns null for an unknown /admin path (in-admin not-found). */
export function adminNavFor(pathname: string): AdminNavItem | null {
  const path = pathname.replace(/\/+$/, "") || "/";
  return ADMIN_NAV.find((n) => n.to === path) ?? null;
}
