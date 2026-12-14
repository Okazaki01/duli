import { z } from 'zod';
import { contentPackSchema } from './p2-contracts';

export const collectionMaxBytes = 8 * 1024 * 1024;
export const collectionMaxEntries = 20;
export const contentCollectionSchema = z.strictObject({
  format: z.literal('DULI_LEARNING_COLLECTION'),
  formatVersion: z.literal(1),
  id: z.string().uuid(),
  title: z.string().trim().min(1).max(120),
  preparedBy: z.string().trim().min(1).max(120),
  createdAt: z.string().datetime(),
  entries: z.array(z.strictObject({
    key: z.string().min(1).max(161),
    sha256: z.string().regex(/^[a-f0-9]{64}$/),
    bytes: z.number().int().positive().max(2 * 1024 * 1024),
    pack: contentPackSchema,
  })).min(1).max(collectionMaxEntries),
});

export type ContentCollection = z.infer<typeof contentCollectionSchema>;
export type CollectionPreview = {
  collection: ContentCollection;
  fingerprint: string;
  added: number;
  existing: number;
  entries: { key: string; existing: boolean; otherVersionKeys: string[] }[];
};
export type CollectionFile = { filename: string; contents: string; fingerprint: string };
export type CollectionImportResult = { keys: string[]; added: number; existing: number; reused: boolean };
