import { existsSync, readFileSync, statSync, createReadStream } from "node:fs";
import { resolve, join } from "node:path";
import { createHash } from "node:crypto";
import type { TextbookCatalog } from "../../../shared/learning-core";
export function textbookLibrary(
  catalog: TextbookCatalog,
  root?: string,
  corpusRoot?: string,
) {
  const checked = new Map<string, { stamp: string; valid: boolean }>(),
    texts = new Map<
      string,
      { page: number; text: string; quality: string }[]
    >();
  function book(id: string) {
    const b = catalog.books.find((b) => b.id === id);
    if (!b) throw Error("TEXTBOOK_NOT_FOUND");
    return b;
  }
  function path(id: string) {
    const b = book(id);
    if (!root) throw Error("TEXTBOOK_SOURCE_UNAVAILABLE");
    const p = resolve(root, b.filename);
    if (
      !p.startsWith(resolve(root) + "\\") &&
      !p.startsWith(resolve(root) + "/")
    )
      throw Error("TEXTBOOK_SOURCE_UNAVAILABLE");
    if (!existsSync(p)) throw Error("TEXTBOOK_SOURCE_UNAVAILABLE");
    const stat = statSync(p);
    const stamp = `${stat.size}:${stat.mtimeMs}`;
    let check = checked.get(id);
    if (check?.stamp !== stamp) {
      check = {
        stamp,
        valid:
          createHash("sha256").update(readFileSync(p)).digest("hex") ===
          b.sha256,
      };
      checked.set(id, check);
    }
    if (!check.valid) throw Error("TEXTBOOK_SOURCE_CHANGED");
    return p;
  }
  function pages(id: string) {
    const b = book(id);
    path(id);
    if (!corpusRoot) throw Error("TEXTBOOK_TEXT_UNAVAILABLE");
    if (!texts.has(id)) {
      const p = join(corpusRoot, id + ".pages.json");
      if (!existsSync(p)) throw Error("TEXTBOOK_TEXT_UNAVAILABLE");
      const data = JSON.parse(readFileSync(p, "utf8"));
      if (data.sha256 !== b.sha256 || data.pages.length !== b.pages)
        throw Error("TEXTBOOK_SOURCE_CHANGED");
      texts.set(id, data.pages);
    }
    return texts.get(id)!;
  }
  return {
    book,
    path,
    status() {
      const present = catalog.books.filter(
        (b) => root && existsSync(join(root, b.filename)),
      ).length;
      return {
        available: present > 0,
        rootConfigured: !!root,
        message: present
          ? `${present}/${catalog.books.length} 册本地原文件可用；OCR文字须对照原页，尚未专业逐字校对。`
          : "当前未连接本地教材原文件；仍可使用内置原创基础训练、计划与模考。",
      };
    },
    page(id: string, page: number) {
      const b = book(id);
      if (!Number.isInteger(page) || page < 1 || page > b.pages)
        throw Error("TEXTBOOK_PAGE_INVALID");
      const p = pages(id).find((p) => p.page === page);
      return {
        bookId: id,
        page,
        text: p?.text ?? "",
        quality: p?.quality ?? "low-text",
        notice: "此为扫描图的OCR辅助文字，公式、表格和数值请核对原页。",
      };
    },
    search(query: string, bookId?: string) {
      const q = query.trim();
      if (q.length < 2 || q.length > 80) throw Error("TEXTBOOK_QUERY_INVALID");
      const results: {
        bookId: string;
        page: number;
        excerpt: string;
        quality: string;
      }[] = [];
      for (const b of catalog.books.filter((b) => !bookId || b.id === bookId)) {
        let source;
        try {
          source = pages(b.id);
        } catch {
          continue;
        }
        for (const p of source) {
          const at = p.text.indexOf(q);
          if (at >= 0) {
            results.push({
              bookId: b.id,
              page: p.page,
              excerpt: p.text.slice(Math.max(0, at - 70), at + q.length + 160),
              quality: p.quality,
            });
            if (results.length >= 30) return results;
          }
        }
      }
      return results;
    },
    stream(id: string, start?: number, end?: number) {
      const p = path(id),
        size = statSync(p).size;
      return {
        size,
        stream: createReadStream(
          p,
          start === undefined ? undefined : { start, end: end ?? size - 1 },
        ),
      };
    },
  };
}
