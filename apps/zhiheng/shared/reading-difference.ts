import type { AccountReadingDocument, ReadingProgress } from '../../../packages/contracts/src/learning-reading';
import type { CloudDocumentAction, CloudDocumentOverview, CloudDocumentPreview } from './cloud-document';

export type ReadingCatalog = { version: string; year: number; books: { id: string; title: string; sha256: string; chapters: { id: string; title: string }[] }[] };
export type ReadingExcluded = { id: string; reason: string };
export type ReadingMetadata = { catalog: ReadingCatalog; excluded: ReadingExcluded[] };
export type ReadingOverview = CloudDocumentOverview<AccountReadingDocument> & { metadata: ReadingMetadata };
export type ReadingPreview = Omit<CloudDocumentPreview<AccountReadingDocument>, 'metadata'> & { metadata: ReadingMetadata };
export type ReadingChange = { id: string; label: string; before?: ReadingProgress; after?: ReadingProgress;
  kind: 'added' | 'removed' | 'completed' | 'reopened' | 'unchanged' | 'retained' | 'incompatible' };
export function readingSourceMatches(record: ReadingProgress, catalog: ReadingCatalog) {
  const book = catalog.books.find(book => book.id === record.bookId);
  return !!book && book.sha256 === record.sha256 && book.chapters.some(chapter => chapter.id === record.chapterId);
}
export function readingDifference(before: AccountReadingDocument | null, after: AccountReadingDocument | null, catalog: ReadingCatalog, action: CloudDocumentAction) {
  const previous = new Map(before?.records.map(record => [record.id, record]) ?? []);
  const target = new Map(after?.records.map(record => [record.id, record]) ?? []);
  const compatibleCatalog = after === null || (after.catalogVersion === catalog.version && after.contentYear === catalog.year);
  const rows: ReadingChange[] = [...new Set([...previous.keys(), ...target.keys()])].sort().map(id => {
    const old = previous.get(id), next = target.get(id), record = next ?? old!;
    const book = catalog.books.find(book => book.id === record.bookId);
    const chapter = book?.chapters.find(chapter => chapter.id === record.chapterId);
    const label = `${book?.title ?? record.bookId} · ${chapter?.title ?? record.chapterId}`;
    let kind: ReadingChange['kind'];
    if (action === 'adopt' && next && (!compatibleCatalog || !readingSourceMatches(next, catalog))) kind = 'incompatible';
    else if (!next) kind = action === 'adopt' ? 'retained' : 'removed';
    else if (!old) kind = 'added';
    else if (old.completed === next.completed) kind = 'unchanged';
    else kind = next.completed ? 'completed' : 'reopened';
    return { id, label, before: old, after: next, kind };
  });
  return { rows, compatible: compatibleCatalog && rows.every(row => row.kind !== 'incompatible') };
}
