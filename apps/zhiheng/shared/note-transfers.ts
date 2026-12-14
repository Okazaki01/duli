import type { NoteCreationProof } from '../../../packages/contracts/src/note-exchange';

export type NoteTransferRequest = { title: string; body: string; operationId: string };
export type NoteTransferPending = {
  operationId: string; localId: string; localRevision: number; request: NoteTransferRequest;
  requestHash: string; createdAt: string; legacy: boolean;
  generation?: string;
};
export type NoteTransferPreview = {
  id: string; operationId: string; fingerprint: string; expiresAt: string;
  origin: string; accountId: string; localId: string; localRevision: number;
  title: string; body: string; bytes: number; legacy: boolean;
};
export type NoteTransferResult = { status: 'ACKNOWLEDGED'; proof: NoteCreationProof } | { status: 'UNKNOWN' };
