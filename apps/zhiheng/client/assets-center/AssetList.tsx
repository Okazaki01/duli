import { Folder, Grid, List, Star } from "lucide-react";
import { labels, type Asset } from "./types";

interface AssetListProps {
  query: string;
  category: string;
  sort: string;
  view: string;
  formats: string[];
  items: Asset[];
  loading: boolean;
  error: string;
  grid: boolean;
  offset: number;
  next: number | null;
  onQuery: (value: string) => void;
  onCategory: (value: string) => void;
  onSort: (value: string) => void;
  onView: (value: string) => void;
  onFilter: (key: string, value: string) => void;
  onGrid: (value: boolean) => void;
  onOffset: (value: number) => void;
  onOpen: (asset: Asset) => void;
  onFavorite: (asset: Asset) => void;
}

export function AssetList({
  query,
  category,
  sort,
  view,
  formats,
  items,
  loading,
  error,
  grid,
  offset,
  next,
  onQuery,
  onCategory,
  onSort,
  onView,
  onFilter,
  onGrid,
  onOffset,
  onOpen,
  onFavorite,
}: AssetListProps) {
  return (
    <section>
      <div className="ac-tools">
        <input
          aria-label="搜索资产"
          placeholder="搜索名称…"
          value={query}
          onChange={(e) => {
            onQuery(e.target.value);
            onOffset(0);
          }}
        />
        <select
          aria-label="资产分类"
          value={category}
          onChange={(e) => {
            onCategory(e.target.value);
            onOffset(0);
          }}
        >
          <option value="">全部类型</option>
          {formats.map((f) => (
            <option key={f} value={f}>
              {labels[f] ?? f}
            </option>
          ))}
        </select>
        <select
          aria-label="排序"
          value={sort}
          onChange={(e) => {
            onSort(e.target.value);
            onOffset(0);
          }}
        >
          <option value="updated">最近更新</option>
          <option value="created">创建时间</option>
          <option value="name">名称</option>
        </select>
        <button aria-label="切换视图" onClick={() => onGrid(!grid)}>
          {grid ? <List size={16} /> : <Grid size={16} />}
        </button>
      </div>
      <details>
        <summary>更多筛选</summary>
        <div className="ac-filters">
          {Object.entries({
            subject: "科目",
            tag: "标签",
            year: "年度",
            source: "来源类型",
            state: "处理状态",
            review: "审核状态",
            since: "创建于（日期）",
          }).map(([key, label]) => (
            <label key={key}>
              {label}
              <input
                type={key === "since" ? "date" : "text"}
                onChange={(e) => {
                  onFilter(
                    key,
                    key === "since" && e.target.value
                      ? new Date(e.target.value).toISOString()
                      : e.target.value,
                  );
                  onOffset(0);
                }}
              />
            </label>
          ))}
        </div>
      </details>
      <nav>
        {[
          ["all", "全部资产"],
          ["recent", "最近使用"],
          ["favorites", "我的收藏"],
          ["trash", "回收站"],
        ].map(([key, label]) => (
          <button
            className={view === key ? "sel" : ""}
            key={key}
            onClick={() => {
              onView(key);
              onOffset(0);
            }}
          >
            {label}
          </button>
        ))}
      </nav>
      {loading ? (
        <p role="status">正在读取资料…</p>
      ) : !items.length ? (
        <div className="ac-empty">
          <Folder />
          <h3>{error ? "资料暂不可用" : "这里还没有匹配的资料"}</h3>
          <p>可调整筛选条件，或从接收台导入第一份资料。</p>
        </div>
      ) : (
        <div className={grid ? "ac-cards" : "ac-list"}>
          {items.map((asset) => (
            <article key={asset.id}>
              <button className="ac-open" onClick={() => onOpen(asset)}>
                <span className="ac-folder" aria-hidden="true">
                  <i />
                </span>
                <b>{asset.name}</b>
                <small>
                  {labels[asset.category] ?? asset.category} · v{asset.revision}{" "}
                  ·{" "}
                  {asset.deleted_at
                    ? "点击恢复"
                    : asset.state === "QUARANTINED"
                      ? "安全隔离"
                      : "可用"}
                </small>
              </button>
              {!asset.deleted_at && (
                <button aria-label="切换收藏" onClick={() => onFavorite(asset)}>
                  <Star
                    size={14}
                    fill={asset.favorite ? "currentColor" : "none"}
                  />
                </button>
              )}
            </article>
          ))}
        </div>
      )}
      <footer>
        <button
          disabled={!offset}
          onClick={() => onOffset(Math.max(0, offset - 40))}
        >
          上一页
        </button>{" "}
        {Math.floor(offset / 40) + 1}{" "}
        <button disabled={next === null} onClick={() => onOffset(next ?? 0)}>
          下一页
        </button>
      </footer>
    </section>
  );
}
