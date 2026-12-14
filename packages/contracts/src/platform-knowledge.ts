import { z } from 'zod';

export const publicKnowledgeCapability = 'public-knowledge-read-v1';
export const publishedLibraryId = z.string().regex(/^[a-z0-9][a-z0-9_-]{0,63}$/);
export const publicLibrarySchema = z.strictObject({ id: publishedLibraryId, name: z.string().min(1).max(100) });
export const publicCatalogSchema = z.strictObject({ libraries: z.array(publicLibrarySchema).max(100) });
export const publicSearchSchema = z.strictObject({ libraryId: publishedLibraryId, query: z.string().trim().min(1).max(500) });
export const publicResultsSchema = z.strictObject({ hits: z.array(z.strictObject({
  documentId: z.string().min(1).max(160), fragmentId: z.string().min(1).max(160),
  title: z.string().max(500), text: z.string().max(1600),
})).max(10) });
export type PublicCatalog = z.infer<typeof publicCatalogSchema>;
export type PublicSearchResults = z.infer<typeof publicResultsSchema>;
