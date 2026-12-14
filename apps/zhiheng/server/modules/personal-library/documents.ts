import { createReadStream } from 'node:fs';
import { open } from 'node:fs/promises';
import { createInterface } from 'node:readline';
import { pathToFileURL } from 'node:url';
import mammoth from 'mammoth';
import type { PersonalLibraryDocument } from '../../../shared/personal-library';

export type TextSection = { text: string; locator: string };
type WordNode = { type: string; value?: string; children?: WordNode[] };

function wordText(node: WordNode): string {
  if (node.type === 'text') return node.value ?? '';
  if (node.type === 'tab') return ' ';
  if (node.type === 'break') return '\n';
  return (node.children ?? []).map(wordText).join('');
}

async function wordSections(path: string): Promise<TextSection[]> {
  const sections: TextSection[] = [];
  await mammoth.convertToHtml({ path }, {
    transformDocument(document: WordNode) {
      let paragraph = 0, table = 0;
      for (const child of document.children ?? []) {
        if (child.type === 'table') {
          table++;
          (child.children ?? []).forEach((row, index) => {
            const text = (row.children ?? []).map(cell =>
              (cell.children ?? []).map(wordText).join(' ').trim()).join(' | ');
            if (text.replace(/[|\s]/g, '')) sections.push({ text, locator: '表格 ' + table + ' 第 ' + (index + 1) + ' 行' });
          });
        } else {
          paragraph++;
          const text = wordText(child).trim();
          if (text) sections.push({ text, locator: '正文第 ' + paragraph + ' 段' });
        }
      }
      return { ...document, children: [] };
    },
  });
  return sections;
}

async function* pdfSections(path: string): AsyncGenerator<TextSection> {
  const file = await open(path, 'r');
  try {
    const header = Buffer.alloc(1024);
    const { bytesRead } = await file.read(header, 0, header.length, 0);
    if (!header.subarray(0, bytesRead).includes('%PDF-')) throw new Error('PDF_FORMAT');
  } finally {
    await file.close();
  }
  const { getDocument } = await import('pdfjs-dist/legacy/build/pdf.mjs');
  const task = getDocument({ url: pathToFileURL(path).href, useSystemFonts: true });
  try {
    const pdf = await task.promise;
    for (let index = 1; index <= pdf.numPages; index++) {
      const page = await pdf.getPage(index);
      const content = await page.getTextContent();
      const text = content.items.map(item => 'str' in item ? item.str + (item.hasEOL ? '\n' : '') : '').join('').trim();
      page.cleanup();
      if (text) yield { text, locator: 'PDF 第 ' + index + ' 页' };
    }
  } finally {
    await task.destroy();
  }
}

function* split(section: TextSection): Generator<TextSection> {
  const characters = Array.from(section.text.trim());
  const chunkSize = 512, overlap = 64;
  for (let start = 0; start < characters.length;) {
    let end = Math.min(start + chunkSize, characters.length);
    if (end < characters.length) {
      for (let cut = end; cut >= start + 360; cut--) {
        if ('。！？；\n'.includes(characters[cut - 1])) { end = cut; break; }
      }
    }
    const text = characters.slice(start, end).join('').trim();
    if (text) yield { text, locator: section.locator };
    if (end === characters.length) return;
    start = end - overlap;
  }
}

export async function* documentSections(path: string, kind: PersonalLibraryDocument['kind']): AsyncGenerator<TextSection> {
  if (kind === 'pdf') {
    for await (const section of pdfSections(path)) yield* split(section);
  } else if (kind === 'docx') {
    for (const section of await wordSections(path)) yield* split(section);
  } else {
    const lines = createInterface({ input: createReadStream(path, { encoding: 'utf8' }), crlfDelay: Infinity });
    const group: string[] = [];
    let line = 0, first = 1, length = 0;
    for await (const text of lines) {
      line++;
      if (!group.length) first = line;
      group.push(text);
      length += text.length + 1;
      if (length >= 360 || !text.trim()) {
        yield* split({ text: group.join('\n'), locator: '文本第 ' + first + ' 行' });
        group.length = 0;
        length = 0;
      }
    }
    if (group.length) yield* split({ text: group.join('\n'), locator: '文本第 ' + first + ' 行' });
  }
}
