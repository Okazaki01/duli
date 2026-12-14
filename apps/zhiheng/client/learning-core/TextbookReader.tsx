import { useEffect, useRef, useState } from "react";
import BookPdfCanvas from '../components/BookPdfCanvas';
import { api, ApiError, useWorkspace } from "../workspace";
import type { Chapter, Textbook } from "../../shared/learning-core";
import AccountTextbookReader from '../account-web/AccountTextbookReader';

export default function TextbookReader() {
  const { state } = useWorkspace();
  return state.runtime?.mode === 'account-web' ? <AccountTextbookReader /> : <LocalTextbookReader />;
}
function LocalTextbookReader() {
  const w = useWorkspace(),
    core = w.state.learningCore!;
  const initialBook=core.catalog.books.find(b=>b.id===w.textbookReference?.bookId)??core.catalog.books[0];
  const initialChapter=initialBook?.chapters.find(c=>c.id===w.textbookReference?.chapterId)??initialBook?.chapters.find(c=>w.textbookReference?.page&&w.textbookReference.page>=c.startPage&&w.textbookReference.page<=c.endPage)??initialBook?.chapters[0];
  const [bookId, B] = useState(initialBook?.id ?? ""),
    [chapterId, C] = useState(initialChapter?.id ?? "");
  const book = core.catalog.books.find((b) => b.id === bookId)!,
    chapter = book?.chapters.find((c) => c.id === chapterId);
  const initial = core.reading.find(
    (r) =>
      r.bookId === bookId &&
      r.chapterId === chapterId &&
      r.sha256 === book?.sha256,
  );
  const [page, P] = useState(Math.min(book?.pages??1,Math.max(1,w.textbookReference?.page??chapter?.startPage??1))),
    [allow, A] = useState(false),
    [text, T] = useState(""),
    [textPage, TP] = useState(1),
    [note, N] = useState(initial?.note ?? ""),
    [completed, D] = useState(initial?.completed ?? false),
    [rev, R] = useState(initial?.revision ?? 0),
    [dirty, Dirty] = useState(false),
    [pending, Busy] = useState(false),
    [error, E] = useState(""),
    [query, Q] = useState(""),
    [results, Results] = useState<
      { bookId: string; page: number; excerpt: string; quality: string }[]
    >([]);
  const [toolTab, setToolTab] = useState<"chapter" | "notes" | "search">("chapter");
  const [searching, setSearching] = useState(false),
    [searched, setSearched] = useState(false);
  const [root, Root] = useState(""),
    [corpus, Corpus] = useState(""),
    [config, Config] = useState(!core.library.available),
    [sourceOpen, setSourceOpen] = useState(!core.library.available);
  const position = useRef(""),
    searchRequest = useRef(0);
  const chapterStrip=useRef<HTMLDivElement>(null);
  useEffect(()=>{
    const strip=chapterStrip.current, tab=strip?.querySelector<HTMLButtonElement>('[aria-current="true"]');
    if(!strip||!tab||strip.scrollWidth<=strip.clientWidth)return;
    const bounds=strip.getBoundingClientRect(), item=tab.getBoundingClientRect();
    if(item.left<bounds.left)strip.scrollLeft+=item.left-bounds.left;
    else if(item.right>bounds.right)strip.scrollLeft+=item.right-bounds.right;
  },[bookId,chapterId]);
  position.current = bookId + ":" + page;
  useEffect(() => {
    T("");
  }, [bookId, page]);
  function leave() {
    return !dirty || window.confirm("教材笔记尚未保存，确定离开吗？");
  }
  useEffect(() => {
    w.setNavigationGuard(dirty ? leave : null);
    const unload = (e: BeforeUnloadEvent) => {
      if (dirty) {
        e.preventDefault();
        e.returnValue = "";
      }
    };
    window.addEventListener("beforeunload", unload);
    return () => {
      w.setNavigationGuard(null);
      window.removeEventListener("beforeunload", unload);
    };
  }, [dirty]);
  function select(b: Textbook, c: Chapter) {
    if (pending || !leave()) return;
    searchRequest.current++;
    Results([]);
    setSearching(false);
    setSearched(false);
    B(b.id);
    C(c.id);
    P(c.startPage);
    const old = core.reading.find(
      (r) => r.bookId === b.id && r.chapterId === c.id && r.sha256 === b.sha256,
    );
    N(old?.note ?? "");
    D(old?.completed ?? false);
    R(old?.revision ?? 0);
    Dirty(false);
    T("");
    E("");
  }
  async function save() {
    if (!chapter || pending || !w.beginMutation()) return;
    Busy(true);
    E("");
    try {
      const record = await api<{ revision: number }>(
        "/learning/core/reading",
        "PUT",
        {
          bookId,
          chapterId,
          completed,
          note,
          expectedRevision: rev,
          allowReferenceYear: allow,
        },
      );
      R(record.revision);
      Dirty(false);
      await w.refresh();
      w.setToast("教材笔记和阅读状态已保存。");
    } catch (e) {
      E((e as Error).message);
      if (e instanceof ApiError && e.code === "CORE_READING_CHANGED")
        await w.refresh().catch(() => {});
    } finally {
      Busy(false);
      w.endMutation();
    }
  }
  async function ocr() {
    const at = position.current;
    E("");
    try {
      const result = await api<{ text: string; notice: string }>(
        `/learning/core/textbooks/${bookId}/pages/${page}`,
      );
      if (position.current !== at) return;
      TP(page);
      T(result.text || "本页无可提取文字，请阅读原页。");
    } catch (e) {
      if (position.current === at) E((e as Error).message);
    }
  }
  async function search() {
    if (!query.trim()) { E("请输入要查找的内容。"); return; }
    const request = ++searchRequest.current;
    setSearching(true);
    setSearched(false);
    E("");
    try {
      const found = await api<
        { bookId: string; page: number; excerpt: string; quality: string }[]
      >(
        `/learning/core/textbooks/search?q=${encodeURIComponent(query)}&bookId=${bookId}`,
      );
      if (request === searchRequest.current) { Results(found); setSearched(true); }
    } catch (e) {
      if (request === searchRequest.current) E((e as Error).message);
    } finally {
      if (request === searchRequest.current) setSearching(false);
    }
  }
  async function connect() {
    if (pending || !w.beginMutation()) return;
    Busy(true);
    E("");
    try {
      await api("/learning/core/library/connect", "POST", {
        root,
        corpusRoot: corpus || undefined,
        acknowledgeLocal: true,
      });
      await w.refresh();
      Config(false);
      setSourceOpen(false);
      w.setToast("六本教材已核对并连接。");
    } catch (e) {
      E((e as Error).message);
    } finally {
      Busy(false);
      w.endMutation();
    }
  }
  const usable = core.year === w.state.profile.targetYear || allow;
  return (
    <div className="lc-reading">
      <div className="lc-source-strip">
        <div>
          <strong>本地教材</strong>
          <span>{core.library.available
            ? core.library.message.replace("册本地原文件可用；OCR文字须对照原页，尚未专业逐字校对。", "本教材文件已找到。识别文字尚未经专业逐字校对，请对照原页。")
            : "教材尚未连接。可以先做示例题或制定学习计划。"}</span>
        </div>
        <details className="lc-source-details" open={sourceOpen} onToggle={(event) => setSourceOpen(event.currentTarget.open)}>
          <summary>{core.library.available ? "教材来源与设置" : "连接教材"}</summary>
          <div className="lc-source-popup">
            <p>
              这些 2026 年扫描教材由用户提供。版权页已核对，扫描来源和分享权限仍需核实。
              教材原文与独砺原创教学内容分别保存。
            </p>
            <button
              type="button"
              className="secondary"
              onClick={() => Config(!config)}
              disabled={pending}
            >
              {config ? "收起教材设置" : "填写教材位置"}
            </button>
            {config && (
              <section className="lc-source-form">
                <h3>找到你的教材文件夹</h3>
                <p>打开存放六本教材的文件夹，复制文件管理器顶部的地址并粘贴到下方。应用会逐册核对文件，文件夹地址不会放入学习备份。</p>
                <label>
                  教材目录
                  <input
                    aria-label="教材目录"
                    value={root}
                    onChange={(e) => Root(e.target.value)}
                    placeholder={"例如 D:\\学习资料\\教材"}
                  />
                </label>
                <details>
                  <summary>教材搜索设置（可选）</summary>
                  <label>
                    识别文字文件夹
                    <input value={corpus} onChange={(e) => Corpus(e.target.value)} placeholder="如果已有教材识别文字，请填写所在文件夹" />
                  </label>
                </details>
                <button
                  className="primary"
                  disabled={pending || !root}
                  onClick={() => void connect()}
                >
                  核对并连接教材
                </button>
              </section>
            )}
          </div>
        </details>
      </div>
      {core.year !== w.state.profile.targetYear && (
        <label className="lc-notice lc-check lc-reading-year">
          <input
            type="checkbox"
            checked={allow}
            onChange={(e) => A(e.target.checked)}
          />
          我了解目标为 {w.state.profile.targetYear} 年，资料为 2026 版本，
          仅作为基础参考，不自动视为目标年度适用。
        </label>
      )}
      {error && <p role="alert" className="lc-error">{error}</p>}

      <div className="lc-book-layout">
        <aside className="lc-chapters" aria-label="教材目录">
          <div className="lc-column-heading">
            <h2>教材目录</h2>
            <span>{book?.chapters.length ?? 0} 章</span>
          </div>
          <label>
            <span className="lc-field-caption">选择科目</span>
            <select
              aria-label="教材科目"
              disabled={pending}
              value={bookId}
              onChange={(e) => {
                const nextBook = core.catalog.books.find((item) => item.id === e.target.value);
                if (nextBook?.chapters[0]) select(nextBook, nextBook.chapters[0]);
              }}
            >
              {core.catalog.books.map((item) => (
                <option key={item.id} value={item.id}>
                  {item.title} · {item.chapters.length} 章
                </option>
              ))}
            </select>
          </label>
          <p className="lc-edition">{book?.edition} · {book?.pages} 页</p>
          <div className="lc-chapter-list" ref={chapterStrip}>
            {book?.chapters.map((item) => {
              const read = core.reading.some(
                (record) => record.chapterId === item.id &&
                  record.sha256 === book.sha256 && record.completed,
              );
              return (
                <button
                  key={item.id}
                  className={chapterId === item.id ? "selected" : ""}
                  disabled={pending}
                  onClick={() => select(book, item)}
                  aria-current={chapterId === item.id ? "true" : undefined}
                >
                  <span>第 {item.number} 章 {read && "· 已阅读"}</span>
                  <strong>{item.title}</strong>
                  <small>PDF {item.startPage}–{item.endPage} 页 · 约 {item.estimatedMinutes} 分钟</small>
                </button>
              );
            })}
          </div>
        </aside>

        <section className="lc-reading-page" aria-label="教材原页">
          <header className="lc-reading-page-heading">
            <div>
              <span>{book?.title}</span>
              <h2>{chapter?.title ?? "选择章节"}</h2>
            </div>
            {chapter && <span>PDF {chapter.startPage}–{chapter.endPage} 页</span>}
          </header>
          {usable && book && chapter ? (
            <>
              <div className="lc-page-controls">
                <button className="secondary" disabled={page <= 1} onClick={() => P((value) => Math.max(1, value - 1))}>
                  上一页
                </button>
                <label>
                  <span>PDF 页码</span>
                  <input
                    aria-label="PDF页码"
                    type="number"
                    min={1}
                    max={book.pages}
                    value={page}
                    onChange={(e) => {
                      const value = Number(e.target.value);
                      if (Number.isInteger(value) && value >= 1 && value <= book.pages) P(value);
                    }}
                  />
                </label>
                <span className="lc-page-total">/ {book.pages}</span>
                <button className="secondary" disabled={page >= book.pages} onClick={() => P((value) => Math.min(book.pages, value + 1))}>
                  下一页
                </button>
                <button className="text-button" onClick={() => void ocr()}>
                  查看本页识别文字
                </button>
              </div>
              <BookPdfCanvas url={`/api/learning/core/textbooks/${bookId}/pdf`} page={page} label={`教材PDF第${page}页`} />
              {text && (
                <details open className="lc-ocr">
                  <summary>PDF 第 {textPage} 页识别文字 · 请对照原页</summary>
                  <pre>{text}</pre>
                </details>
              )}
            </>
          ) : (
            <div className="lc-reader-placeholder">
              <strong>{chapter ? "准备阅读教材" : "暂无可用章节"}</strong>
              <p>{chapter ? "请先在上方确认资料年度，再打开教材原页和章节笔记。" : "请连接教材目录后选择章节。"}</p>
            </div>
          )}
        </section>

        <details className="lc-reading-tools" open>
          <summary>阅读工具 {dirty && <span>有未保存修改</span>}</summary>
          <div className="lc-tool-tabs" role="tablist" aria-label="阅读工具">
            <button role="tab" aria-selected={toolTab === "chapter"} onClick={() => setToolTab("chapter")}>本章</button>
            <button role="tab" aria-selected={toolTab === "notes"} onClick={() => setToolTab("notes")}>笔记{dirty ? " ·" : ""}</button>
            <button role="tab" aria-selected={toolTab === "search"} onClick={() => setToolTab("search")}>搜索</button>
          </div>
          <div className="lc-tool-content">
            {toolTab === "chapter" && chapter && (
              <div className="lc-chapter-info">
                <h3>本章目标</h3>
                <ul>{chapter.goals.map((goal) => <li key={goal}>{goal}</li>)}</ul>
                <h3>先备知识</h3>
                <p>{chapter.prerequisites.join("、") || "从本章开始建立基础"}</p>
                <h3>关键概念</h3>
                <p>{chapter.keyTerms.join(" · ")}</p>
                <div className="lc-chapter-provenance">
                  <p>印刷起页 {chapter.printedStart} · PDF 起页 {chapter.startPage}</p>
                  <p>{chapter.verification === "toc-and-page-checked" ? "目录与章首页已核对。" : "目录已核对，PDF 定位仍有估计，请核对原页。"}</p>
                  <p>学习目标由独砺整理，阅读和完成记录不代表掌握度或专业认证。</p>
                </div>
              </div>
            )}
            {toolTab === "notes" && (
              usable ? (
                <div className="lc-reading-note">
                  <label>
                    章节笔记
                    <textarea
                      aria-label="章节笔记"
                      value={note}
                      maxLength={20000}
                      rows={9}
                      disabled={pending}
                      onChange={(e) => { N(e.target.value); Dirty(true); }}
                      placeholder="用自己的话解释、记下疑问和原页位置…"
                    />
                  </label>
                  <label className="lc-check">
                    <input
                      type="checkbox"
                      checked={completed}
                      disabled={pending}
                      onChange={(e) => { D(e.target.checked); Dirty(true); }}
                    />
                    我已完成本章阅读（不等于掌握）
                  </label>
                  <button className="primary" disabled={pending || !chapter} onClick={() => void save()}>
                    保存教材笔记与进度
                  </button>
                  {dirty && <p className="lc-unsaved">有未保存修改</p>}
                </div>
              ) : <p>请先在上方确认资料年度。</p>
            )}
            {toolTab === "search" && (
              usable ? (
                <div className="lc-reading-search">
                  <label>
                    搜索这本教材
                    <input
                      aria-label="搜索这本教材"
                      value={query}
                      onChange={(e) => { Q(e.target.value); searchRequest.current++; Results([]); setSearched(false); setSearching(false); E(""); }}
                      maxLength={80}
                    />
                  </label>
                  <button className="secondary" disabled={searching} onClick={() => void search()}>{searching ? "搜索中…" : "搜索教材"}</button>
                  <p className="lc-muted">搜索依据识别文字，可能有错字，请对照教材原页。</p>
                  {searched && !results.length && <p role="status">没有找到相关内容，试试其他关键词。</p>}
                  {results.length > 0 && (
                    <div className="lc-search-results">
                      {results.map((result) => (
                        <button
                          className="lc-search-hit"
                          key={result.bookId + ":" + result.page}
                          onClick={() => { P(result.page); TP(result.page); T(result.excerpt); }}
                        >
                          <strong>PDF {result.page} 页</strong>
                          <span>{result.excerpt}</span>
                        </button>
                      ))}
                    </div>
                  )}
                </div>
              ) : <p>请先在上方确认资料年度。</p>
            )}
          </div>
        </details>
      </div>
    </div>
  );
}
