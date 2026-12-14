import type { NoteWriteRequest, NoteWriteReceipt } from '../../../packages/contracts/src/note-write';

export type { NoteWriteRequest, NoteWriteReceipt };
export type PendingNoteWrite = {
  request: NoteWriteRequest; requestHash: string; createdAt: string;
  targetTitle: string;
  generation?: string;
};
export type NoteWriteResult = { status: 'SETTLED'; receipt: NoteWriteReceipt } | { status: 'UNKNOWN' };
export type NoteWriteOverview = {
  origin: string; accountId: string; pending: PendingNoteWrite | null;
  delivery: (PendingNoteWrite & { receipt: NoteWriteReceipt }) | null;
  rejectedDrafts: (PendingNoteWrite & { receipt: NoteWriteReceipt })[];
};
