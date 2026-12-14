import { z } from 'zod';
import type { ContentPack, LearningUnit } from './p2-contracts';

export const contentSelectionSchema = z.strictObject({
  id: z.string().max(85),
  packId: z.string().regex(/^[a-zA-Z0-9][a-zA-Z0-9._-]{0,79}$/),
  year: z.number().int().min(2026).max(2040),
  packKey: z.string().min(1).max(161),
  revision: z.number().int().positive(),
  updatedAt: z.string().datetime(),
});

export type ContentSelection = z.infer<typeof contentSelectionSchema>;
export type ContentDifference = { field: string; label: string; before: string; after: string };
export type LessonDifference = {
  id: string;
  title: string;
  unit: LearningUnit;
  status: 'added' | 'removed' | 'changed' | 'unchanged';
  fields: ContentDifference[];
  before?: ContentPack['lessons'][number];
  after?: ContentPack['lessons'][number];
};
export type ContentComparison = {
  fromKey: string;
  toKey: string;
  metadata: ContentDifference[];
  lessons: LessonDifference[];
  counts: Record<LessonDifference['status'], number>;
  lessonOrderChanged: boolean;
};
