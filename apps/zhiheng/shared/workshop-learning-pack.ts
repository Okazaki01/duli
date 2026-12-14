import { z } from 'zod';
import { taskSchema } from './contracts';
import { learningUnits, type ContentPack } from './p2-contracts';

export const workshopLearningPackInputSchema = z.strictObject({
  revision: z.number().int().positive(),
  sectionIds: z.array(z.string().uuid()).min(1).max(24),
  unit: z.enum(learningUnits),
  year: z.number().int().min(2026).max(2040),
  version: z.string().regex(/^[a-zA-Z0-9][a-zA-Z0-9._-]{0,79}$/),
  author: z.string().trim().min(1).max(120),
  regulationAsOf: taskSchema.shape.dueDate,
  rights: z.enum(['original', 'licensed']),
  rightsStatement: z.string().trim().min(4).max(4000),
  gaps: z.array(z.string().trim().min(1).max(120)).min(1).max(100),
  minutesPerLesson: z.number().int().min(1).max(120),
}).refine(value => new Set(value.sectionIds).size === value.sectionIds.length, '所选章节重复');

export type WorkshopLearningPackInput = z.infer<typeof workshopLearningPackInputSchema>;
export type WorkshopLearningPackPreview = {
  fingerprint: string;
  digest: string;
  pack: ContentPack;
  existing: boolean;
  notices: string[];
};
export type WorkshopLearningPackConfirmation = {
  input: WorkshopLearningPackInput;
  fingerprint: string;
  acknowledge: true;
};
export type WorkshopLearningPackResult = { key: string; reused: boolean };
export type WorkshopLearningPackFile = { filename: string; digest: string; pack: ContentPack };
