import type { ReactNode } from "react";

interface AdminPageHeaderProps {
  title: string;
  /** mono eyebrow, e.g. 示例数据 · 近 30 天 */
  eyebrow?: string;
  description?: string;
  /** right-aligned actions (filters, buttons) */
  actions?: ReactNode;
  /** data-ocid prefix, e.g. overview → overview.header.section */
  ocid: string;
}

/**
 * Page heading block inside the admin main area. The 示例数据 tag lives in the shared top bar,
 * so every page carries it; this header adds the h1, description and actions.
 */
export function AdminPageHeader({
  title,
  eyebrow,
  description,
  actions,
  ocid,
}: AdminPageHeaderProps) {
  return (
    <header
      data-ocid={`${ocid}.header.section`}
      className="mb-6 flex flex-col gap-4 md:mb-8 md:flex-row md:items-end md:justify-between"
    >
      <div className="min-w-0">
        {eyebrow && (
          <p className="font-mono text-[11px] uppercase tracking-[0.18em] text-primary">
            {eyebrow}
          </p>
        )}
        <h1 className="mt-1.5 font-display text-2xl font-semibold text-foreground md:text-[28px]">
          {title}
        </h1>
        {description && (
          <p className="mt-2 max-w-2xl text-sm leading-relaxed text-muted-foreground">
            {description}
          </p>
        )}
      </div>
      {actions && (
        <div className="flex shrink-0 flex-wrap items-center gap-2">
          {actions}
        </div>
      )}
    </header>
  );
}
