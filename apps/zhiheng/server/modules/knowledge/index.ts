import { randomUUID, createHash } from "node:crypto";
import { z } from "zod";
import { noteSchema, type Note } from "../../../shared/contracts.js";
import type { Repository } from "../../storage.js";
type Journal = { id: string; noteId: string; revision: number; kind: string; createdAt: string };
type Operation = { id: string; digest: string; noteId: string };
type Tombstone = { id: string; revision: number; deletedAt: string };
export function knowledgeService(notes: Repository<Note>, options?: {
  transaction<T>(operation: () => T): T;
  operations: Repository<Operation>;
  tombstones: Repository<Tombstone>;
  journal: Repository<Journal>;
}) {
  const normalized = (n: Note): Note => ({ ...n, revision: n.revision ?? 1 });
  const transact = <T>(fn: () => T) => options ? options.transaction(fn) : fn();
  function event(noteId: string, revision: number, kind: string) {
    const id = randomUUID();
    options?.journal.put(id, {id, noteId, revision, kind, createdAt: new Date().toISOString()});
  }
  return {
    all: () => notes.all().map(normalized),
    get(id: string) { const n = notes.get(id); return n ? normalized(n) : undefined; },
    has(id: string) { return Boolean(notes.get(id) || options?.tombstones.get(id)); },
    restore(items: Note[]) {
      for (const note of items)
        if (!notes.get(note.id) && !options?.tombstones.get(note.id)) notes.put(note.id, normalized(note));
    },
    save(input: unknown, id?: string) {
      const value = noteSchema.extend({revision:z.number().int().positive().optional(),operationId:z.string().uuid().optional()}).parse(input);
      return transact(() => {
        const old = id ? notes.get(id) : undefined;
        if (id && !old) throw new Error("NOT_FOUND");
        if (id && value.revision !== (old?.revision ?? 1)) throw new Error("VERSION_CONFLICT");
        const fields = {title:value.title, content:value.content, subject:value.subject};
        const digest = createHash('sha256').update(JSON.stringify(fields)).digest('hex');
        if (!id && value.operationId) {
          const previous = options?.operations.get(value.operationId);
          if (previous) {
            const existing = notes.get(previous.noteId);
            if (previous.digest !== digest || !existing) throw new Error('IDEMPOTENCY_CONFLICT');
            return normalized(existing);
          }
        }
        const note = {...fields,id:id??randomUUID(),updatedAt:new Date().toISOString(),revision:old?(old.revision??1)+1:1};
        notes.put(note.id,note);
        if(!id && value.operationId) options?.operations.put(value.operationId,{id:value.operationId,digest,noteId:note.id});
        event(note.id,note.revision,old?'NoteRevised.v1':'NoteCreated.v1');
        return note;
      });
    },
    remove(id: string, revision?: number) {
      transact(() => {
        const old=notes.get(id);
        if (!old) throw new Error("NOT_FOUND");
        if (revision !== (old.revision??1)) throw new Error('VERSION_CONFLICT');
        options?.tombstones.put(id,{id,revision:revision+1,deletedAt:new Date().toISOString()});
        notes.remove(id);event(id,revision+1,'NoteDeleted.v1');
      });
    },
  };
}
